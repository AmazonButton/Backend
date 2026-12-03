import { Injectable, Inject, ConflictException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import {
  buildCashflowPeriodSql,
  CashflowDateRange,
  CashflowGroupBy,
} from '../common/cashflow/cashflow-date.util';
import {
  advanceMonotonicTokensInvalidBefore,
  computeMonotonicWatermark,
  isBootstrapSuperAdmin,
  lockUserForWatermark,
} from '../auth/authority.policy';

const SAFE_USER_SELECT = {
  userId: true,
  username: true,
  email: true,
  fullName: true,
  phone: true,
  avatarUrl: true,
  status: true,
};

@Injectable()
export class AdminRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) { }

  async findPendingStores(pagination?: { page?: number; pageSize?: number }) {
    const rawPage = Number(pagination?.page);
    const rawPageSize = Number(pagination?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;
    const take = pageSize;

    const where: any = { status: 'INACTIVE' };
    const [items, total] = await Promise.all([
      this.prisma.store.findMany({
        where,
        include: {
          owner: { select: SAFE_USER_SELECT },
        },
        orderBy: [{ createdAt: 'desc' }, { storeId: 'desc' }],
        skip,
        take,
      }),
      this.prisma.store.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findAllStores(query?: { page?: number; pageSize?: number; search?: string; status?: string }) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;
    const take = pageSize;

    const where: any = {};
    if (query?.status?.trim()) {
      where.status = query.status.trim();
    }
    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { code: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.store.findMany({
        where,
        orderBy: [{ name: 'asc' }, { storeId: 'asc' }],
        include: {
          owner: { select: SAFE_USER_SELECT },
          _count: { select: { iotButtons: true, products: true, orders: true } },
        },
        skip,
        take,
      }),
      this.prisma.store.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findStoreById(storeId: bigint) {
    return this.prisma.store.findUnique({
      where: { storeId },
      include: {
        owner: { select: SAFE_USER_SELECT },
      },
    });
  }

  async updateStoreById(
    storeId: bigint,
    data: {
      name?: string;
      email?: string;
      phone?: string;
      address?: string;
      logoUrl?: string | null;
      latitude?: number;
      longitude?: number;
      status?: string;
    },
  ) {
    return this.prisma.store.update({
      where: { storeId },
      data: {
        ...(data.name && { name: data.name.trim() }),
        ...(data.email !== undefined && { email: data.email ? data.email.trim() : null }),
        ...(data.phone && { phone: data.phone.trim() }),
        ...(data.address && { address: data.address.trim() }),
        ...(data.logoUrl !== undefined && {
          logoUrl: data.logoUrl ? data.logoUrl.trim() : null,
          logoPublicId: null,
        }),
        ...(data.latitude !== undefined && { latitude: data.latitude }),
        ...(data.longitude !== undefined && { longitude: data.longitude }),
        ...(data.status && { status: data.status }),
      },
    });
  }

  async approveStore(storeId: bigint, ownerUserId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      const s = await tx.store.update({
        where: { storeId },
        data: { status: 'ACTIVE' },
      });
      await tx.user.update({
        where: { userId: ownerUserId },
        data: { status: 'ACTIVE' },
      });
      return s;
    });
  }

  async rejectStore(storeId: bigint) {
    return this.prisma.store.update({
      where: { storeId },
      data: { status: 'INACTIVE' },
    });
  }

  async getCounts() {
    const [
      totalStores,
      activeStores,
      totalUsers,
      totalButtons,
      activeButtons,
      totalOrders,
      completedOrders,
      gmvAggregate,
    ] =
      await Promise.all([
        this.prisma.store.count(),
        this.prisma.store.count({ where: { status: 'ACTIVE' } }),
        this.prisma.user.count(),
        this.prisma.ioTButton.count(),
        this.prisma.ioTButton.count({ where: { status: 'ACTIVE' } }),
        this.prisma.order.count(),
        this.prisma.order.count({
          where: { orderStatus: { in: ['DELIVERED', 'COMPLETED'] } },
        }),
        this.prisma.order.aggregate({
          where: { orderStatus: { notIn: ['CANCELLED', 'REJECTED'] } },
          _sum: { totalAmount: true },
        }),
      ]);

    return {
      totalStores,
      activeStores,
      totalUsers,
      totalButtons,
      activeButtons,
      totalOrders,
      completedOrders,
      totalGmv: Number(gmvAggregate._sum.totalAmount || 0),
    };
  }

  async findAuditLogs(query?: { page?: number; pageSize?: number }) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;

    const [orderLogs, totalOrderLogs, priceLogs, totalPriceLogs] = await Promise.all([
      this.prisma.orderStatusHistory.findMany({
        skip,
        take: pageSize,
        orderBy: { changedAt: 'desc' },
        include: {
          changedByUser: { select: SAFE_USER_SELECT },
          order: true,
        },
      }),
      this.prisma.orderStatusHistory.count(),
      this.prisma.productPriceHistory.findMany({
        skip,
        take: pageSize,
        orderBy: { changedAt: 'desc' },
        include: {
          changedByUser: { select: SAFE_USER_SELECT },
          product: true,
        },
      }),
      this.prisma.productPriceHistory.count(),
    ]);

    return { orderLogs, priceLogs, totalOrderLogs, totalPriceLogs, page, pageSize };
  }

  async findUsers(query?: { page?: number; pageSize?: number; search?: string; role?: string; status?: string }) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;
    const take = pageSize;

    const where: any = {};
    if (query?.status?.trim()) {
      where.status = query.status.trim();
    }
    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { fullName: { contains: s, mode: 'insensitive' } },
        { username: { contains: s, mode: 'insensitive' } },
        { email: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s, mode: 'insensitive' } },
      ];
    }
    if (query?.role?.trim()) {
      const role = query.role.trim().toUpperCase();
      if (role === 'CUSTOMER') {
        where.customerProfile = { isNot: null };
      } else if (role === 'STORE_OWNER') {
        where.ownedStores = { some: {} };
      } else {
        where.OR = [
          {
            platformMemberships: {
              some: { status: 'ACTIVE', role: { roleCode: role } },
            },
          },
          {
            storeStaffs: {
              some: { status: 'ACTIVE', role: { roleCode: role } },
            },
          },
        ];
      }
    }

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          userId: true,
          email: true,
          username: true,
          fullName: true,
          phone: true,
          avatarUrl: true,
          status: true,
          createdAt: true,
          customerProfile: true,
          ownedStores: { select: { storeId: true, name: true, code: true, logoUrl: true, status: true } },
          platformMemberships: {
            where: { status: 'ACTIVE' },
            include: { role: true },
          },
          storeStaffs: {
            where: { status: 'ACTIVE' },
            include: { role: true },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { userId: 'desc' }],
        skip,
        take,
      }),
      this.prisma.user.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findUserById(userId: bigint) {
    return this.prisma.user.findUnique({
      where: { userId },
      select: {
        userId: true,
        email: true,
        username: true,
        fullName: true,
        phone: true,
        avatarUrl: true,
        status: true,
        createdAt: true,
        customerProfile: true,
        ownedStores: { select: { name: true, code: true, logoUrl: true } },
      },
    });
  }

  async findUserAuthoritySnapshot(userId: bigint) {
    return this.prisma.user.findUnique({
      where: { userId },
      select: {
        userId: true,
        email: true,
        username: true,
        fullName: true,
        phone: true,
        status: true,
        ownedStores: { select: { storeId: true, status: true } },
        platformMemberships: {
          where: { status: 'ACTIVE' },
          include: { role: true },
        },
        storeStaffs: {
          where: { status: 'ACTIVE' },
          include: { role: true },
        },
      },
    });
  }

  async updateUserStatus(userId: bigint, status: string) {
    return this.prisma.$transaction(async (tx) => {
      const existingWatermark = await lockUserForWatermark(tx, userId);
      const now = new Date();
      const shouldRevokeSessions = status !== 'ACTIVE';
      const nextWatermark = computeMonotonicWatermark(existingWatermark, now);

      const updated = await tx.user.update({
        where: { userId },
        data: shouldRevokeSessions
          ? { status, tokensInvalidBefore: nextWatermark }
          : { status },
        select: SAFE_USER_SELECT,
      });

      if (shouldRevokeSessions) {
        await tx.refreshToken.updateMany({
          where: { userId, isRevoked: false },
          data: { isRevoked: true },
        });
        if (typeof tx.$executeRaw === 'function') {
          await tx.$executeRaw`
            UPDATE users
            SET tokens_invalid_before = GREATEST(
              COALESCE(tokens_invalid_before, to_timestamp(0)),
              ${nextWatermark}
            )
            WHERE user_id = ${userId}
          `;
        }
      }

      return updated;
    });
  }

  async findOrCreateRole(roleCode: string) {
    let role = await this.prisma.role.findUnique({ where: { roleCode } });
    if (!role) {
      role = await this.prisma.role.create({
        data: {
          roleCode,
          roleName: roleCode,
          description: `Vai trÃ² ${roleCode}`,
        },
      });
    }
    return role;
  }

  async updateStaffRole(userId: bigint, roleId: bigint, storeId?: bigint) {
    return this.prisma.$transaction(async (tx) => {
      const existingWatermark = await lockUserForWatermark(tx, userId);
      if (storeId) {
        await tx.storeStaff.updateMany({
          where: { userId, storeId },
          data: { roleId },
        });
      } else {
        await tx.storeStaff.updateMany({
          where: { userId },
          data: { roleId },
        });
      }
      await tx.refreshToken.updateMany({
        where: { userId, isRevoked: false },
        data: { isRevoked: true },
      });
      await advanceMonotonicTokensInvalidBefore(tx, userId, existingWatermark, new Date());
    });
  }

  async findPlatformMemberships(query?: { page?: number; pageSize?: number; status?: string; roleCode?: string }) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;

    const where: any = {};
    if (query?.status?.trim()) {
      where.status = query.status.trim().toUpperCase();
    }
    if (query?.roleCode?.trim()) {
      where.role = { roleCode: query.roleCode.trim().toUpperCase() };
    }

    const [items, total] = await Promise.all([
      this.prisma.platformMembership.findMany({
        where,
        include: {
          user: { select: SAFE_USER_SELECT },
          role: true,
          grantedBy: { select: SAFE_USER_SELECT },
          revokedBy: { select: SAFE_USER_SELECT },
        },
        orderBy: [{ grantedAt: 'desc' }, { membershipId: 'desc' }],
        skip,
        take: pageSize,
      }),
      this.prisma.platformMembership.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async grantPlatformMembershipTx(params: {
    userId: bigint;
    roleCode: string;
    actorUserId?: bigint | null;
    reason?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // Canonical lock order: ALWAYS lock users FIRST before memberships
      const existingWatermark = await lockUserForWatermark(tx, params.userId);

      const targetUser = await tx.user.findUnique({
        where: { userId: params.userId },
        include: {
          ownedStores: { select: { storeId: true, status: true } },
        },
      });
      if (!targetUser) {
        throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y ngÆ°á»i dÃ¹ng');
      }

      if (isBootstrapSuperAdmin(targetUser) && params.roleCode !== 'SUPER_ADMIN') {
        throw new ForbiddenException({
          success: false,
          code: 'BOOTSTRAP_SUPER_ADMIN_PROTECTED',
          message: 'TÃ i khoáº£n bootstrap SUPER_ADMIN Ä‘Æ°á»£c báº£o vá»‡, khÃ´ng thá»ƒ háº¡ hoáº·c thay tháº¿ quyá»n qua API.',
        });
      }

      if (params.roleCode === 'SYSTEM_STAFF' && targetUser.ownedStores && targetUser.ownedStores.length > 0) {
        throw new ConflictException({
          success: false,
          code: 'ROLE_CONFLICT_STORE_OWNER',
          message: 'KhÃ´ng thá»ƒ gÃ¡n vai trÃ² SYSTEM_STAFF cho tÃ i khoáº£n Ä‘ang sá»Ÿ há»¯u cá»­a hÃ ng.',
        });
      }

      let role = await tx.role.findUnique({ where: { roleCode: params.roleCode } });
      if (!role) {
        role = await tx.role.create({
          data: {
            roleCode: params.roleCode,
            roleName: params.roleCode,
            description: `Vai trÃ² ${params.roleCode}`,
          },
        });
      }

      const now = new Date();
      // Revoke any existing active platform memberships cleanly keeping full history
      await tx.platformMembership.updateMany({
        where: { userId: params.userId, status: 'ACTIVE' },
        data: {
          status: 'REVOKED',
          revokedByUserId: params.actorUserId ?? null,
          revokedAt: now,
          reason: params.reason || `Thay tháº¿ quyá»n há»‡ thá»‘ng sang ${params.roleCode}`,
        },
      });

      const created = await tx.platformMembership.create({
        data: {
          userId: params.userId,
          roleId: role.roleId,
          status: 'ACTIVE',
          grantedByUserId: params.actorUserId ?? null,
          grantedAt: now,
          reason: params.reason || `Cáº¥p vai trÃ² ${params.roleCode}`,
        },
        include: {
          user: { select: SAFE_USER_SELECT },
          role: true,
          grantedBy: { select: SAFE_USER_SELECT },
        },
      });

      await tx.refreshToken.updateMany({
        where: { userId: params.userId, isRevoked: false },
        data: { isRevoked: true },
      });
      await advanceMonotonicTokensInvalidBefore(tx, params.userId, existingWatermark, now);

      return created;
    });
  }

  async revokePlatformMembershipTx(params: {
    userId: bigint;
    actorUserId?: bigint | null;
    reason?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const existingWatermark = await lockUserForWatermark(tx, params.userId);

      const targetUser = await tx.user.findUnique({
        where: { userId: params.userId },
        select: { userId: true, email: true, username: true },
      });
      if (!targetUser) {
        throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y ngÆ°á»i dÃ¹ng');
      }
      if (isBootstrapSuperAdmin(targetUser)) {
        throw new ForbiddenException({
          success: false,
          code: 'BOOTSTRAP_SUPER_ADMIN_PROTECTED',
          message: 'TÃ i khoáº£n bootstrap SUPER_ADMIN Ä‘Æ°á»£c báº£o vá»‡, khÃ´ng thá»ƒ thu há»“i quyá»n quáº£n trá»‹ tá»‘i cao qua API.',
        });
      }

      const now = new Date();
      const updated = await tx.platformMembership.updateMany({
        where: { userId: params.userId, status: 'ACTIVE' },
        data: {
          status: 'REVOKED',
          revokedByUserId: params.actorUserId ?? null,
          revokedAt: now,
          reason: params.reason || 'Thu há»“i vai trÃ² há»‡ thá»‘ng bá»Ÿi quáº£n trá»‹ viÃªn',
        },
      });

      // Also revoke any legacy admin rows remaining in store_staff for completeness
      await tx.storeStaff.updateMany({
        where: {
          userId: params.userId,
          status: 'ACTIVE',
          role: { roleCode: { in: ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'] } },
        },
        data: { status: 'INACTIVE', leftAt: now },
      });

      await tx.refreshToken.updateMany({
        where: { userId: params.userId, isRevoked: false },
        data: { isRevoked: true },
      });
      await advanceMonotonicTokensInvalidBefore(tx, params.userId, existingWatermark, now);

      return { revokedCount: updated.count };
    });
  }

  async findSubscriptionPlanByCode(planCode: string) {
    return this.prisma.subscriptionPlan.findUnique({ where: { planCode } });
  }

  async createSubscriptionPlan(data: any) {
    return this.prisma.subscriptionPlan.create({ data });
  }

  async findAllSubscriptionPlans() {
    return this.prisma.subscriptionPlan.findMany({ orderBy: { price: 'asc' } });
  }

  async findSubscriptionPlanById(planId: bigint) {
    return this.prisma.subscriptionPlan.findUnique({ where: { planId } });
  }

  async updateSubscriptionPlan(planId: bigint, data: any) {
    return this.prisma.subscriptionPlan.update({ where: { planId }, data });
  }

  async findRentalPackageByCode(packageCode: string) {
    return this.prisma.rentalPackage.findUnique({ where: { packageCode } });
  }

  async createRentalPackage(data: any) {
    const depositFee = data.depositFee ?? data.depositAmount ?? 0;
    const isActive = data.isActive ?? (data.status === 'ACTIVE' || data.status === undefined);
    return this.prisma.rentalPackage.create({
      data: {
        packageCode: data.packageCode,
        packageName: data.packageName,
        description: data.description,
        buttonQuantity: data.buttonQuantity ?? 1,
        monthlyPrice: data.monthlyPrice,
        depositFee,
        isActive,
      },
    });
  }

  async findAllRentalPackages() {
    return this.prisma.rentalPackage.findMany({ orderBy: { monthlyPrice: 'asc' } });
  }

  async findRentalPackageById(packageId: bigint) {
    return this.prisma.rentalPackage.findUnique({ where: { packageId } });
  }

  async updateRentalPackage(packageId: bigint, data: any) {
    return this.prisma.rentalPackage.update({ where: { packageId }, data });
  }

  async findWithdrawals(query?: { page?: number; pageSize?: number; status?: string; storeId?: string; fromDate?: string; toDate?: string }) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;
    const take = pageSize;

    const where: any = {};
    if (query?.status?.trim()) {
      where.status = query.status.trim().toUpperCase();
    }
    if (query?.storeId?.trim()) {
      try {
        where.wallet = { storeId: BigInt(query.storeId.trim()) };
      } catch {
        // ignore
      }
    }
    if (query?.fromDate || query?.toDate) {
      where.requestedAt = {};
      if (query.fromDate) where.requestedAt.gte = new Date(query.fromDate);
      if (query.toDate) where.requestedAt.lte = new Date(query.toDate);
    }

    const [items, total] = await Promise.all([
      this.prisma.storeWithdrawal.findMany({
        where,
        include: {
          wallet: { include: { store: true } },
          approvedByUser: { select: SAFE_USER_SELECT },
        },
        orderBy: [{ requestedAt: 'desc' }, { withdrawalId: 'desc' }],
        skip,
        take,
      }),
      this.prisma.storeWithdrawal.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findWithdrawalById(withdrawalId: bigint) {
    return this.prisma.storeWithdrawal.findUnique({
      where: { withdrawalId },
      include: {
        wallet: true,
        approvedByUser: { select: SAFE_USER_SELECT },
      },
    });
  }

  async updateWithdrawal(withdrawalId: bigint, data: any) {
    return this.prisma.storeWithdrawal.update({ where: { withdrawalId }, data });
  }

  async supplementPayoutIdIfAllowed(
    withdrawalId: bigint,
    providerReferenceId: string,
    providerPayoutId: string | null,
    adminUserId?: bigint | null,
  ): Promise<boolean> {
    const count = await this.prisma.$executeRaw`
      UPDATE store_withdrawals
      SET provider_payout_id = COALESCE(${providerPayoutId}, provider_payout_id),
          provider_reference_id = ${providerReferenceId},
          approved_by_user_id = COALESCE(${adminUserId}, approved_by_user_id),
          processed_at = COALESCE(processed_at, NOW()),
          updated_at = NOW()
      WHERE withdrawal_id = ${withdrawalId}
        AND (provider_reference_id = ${providerReferenceId} OR provider_reference_id IS NULL)
        AND status IN ('PENDING', 'PROCESSING')
    `;
    return count > 0;
  }

  async rejectWithdrawalTransaction(withdrawal: any, reason: string, adminUserId?: bigint) {
    return this.prisma.$transaction(async (tx) => {
      // Lock withdrawal row exclusively first to prevent concurrent payout / claim race condition
      const [lockedWithdrawal] = await tx.$queryRaw<Array<{
        withdrawal_id: bigint;
        status: string;
        amount: any;
        wallet_id: bigint;
        withdrawal_code: string;
      }>>`
        SELECT withdrawal_id, status, amount, wallet_id, withdrawal_code
        FROM store_withdrawals
        WHERE withdrawal_id = ${withdrawal.withdrawalId}
        FOR UPDATE
      `;

      if (!lockedWithdrawal) throw new Error('YÃªu cáº§u rÃºt tiá»n khÃ´ng tá»“n táº¡i');
      if (lockedWithdrawal.status !== 'PENDING') {
        throw new Error(
          `YÃªu cáº§u rÃºt tiá»n Ä‘ang á»Ÿ tráº¡ng thÃ¡i ${lockedWithdrawal.status}, khÃ´ng thá»ƒ tá»« chá»‘i`
        );
      }

      const [wallet] = await tx.$queryRaw<Array<{
        wallet_id: bigint;
        balance: any;
        frozen_balance: any;
      }>>`
        SELECT wallet_id, balance, frozen_balance
        FROM store_wallets
        WHERE wallet_id = ${lockedWithdrawal.wallet_id}
        FOR UPDATE
      `;
      if (!wallet) throw new Error('VÃ­ khÃ´ng tá»“n táº¡i');

      const refundAmount = new Prisma.Decimal(lockedWithdrawal.amount);
      const balanceBefore = new Prisma.Decimal(wallet.balance);
      const balanceAfter = balanceBefore.plus(refundAmount);
      const currentFrozen = new Prisma.Decimal(wallet.frozen_balance || 0);
      if (currentFrozen.lt(refundAmount)) {
        throw new ConflictException(
          `Sai lá»‡ch káº¿ toÃ¡n: Sá»‘ dÆ° Ä‘Ã³ng bÄƒng (${currentFrozen.toString()}) nhá» hÆ¡n sá»‘ tiá»n tá»« chá»‘i hoÃ n (${refundAmount.toString()}). Rollback Ä‘á»ƒ báº£o toÃ n dá»¯ liá»‡u tÃ i chÃ­nh.`
        );
      }
      const frozenAfter = currentFrozen.minus(refundAmount);

      await tx.storeWallet.update({
        where: { walletId: wallet.wallet_id },
        data: {
          balance: balanceAfter,
          frozenBalance: frozenAfter,
        },
      });

      await tx.walletTransaction.create({
        data: {
          walletId: wallet.wallet_id,
          amount: refundAmount,
          type: 'WITHDRAWAL_REFUND',
          balanceBefore,
          balanceAfter,
          referenceId: lockedWithdrawal.withdrawal_code,
          description: `HoÃ n tiá»n yÃªu cáº§u rÃºt #${lockedWithdrawal.withdrawal_code} bá»‹ tá»« chá»‘i: ${reason}`,
        },
      });

      return tx.storeWithdrawal.update({
        where: { withdrawalId: lockedWithdrawal.withdrawal_id },
        data: {
          status: 'REJECTED',
          rejectionReason: reason,
          approvedByUserId: adminUserId || null,
          processedAt: new Date(),
        },
      });
    });
  }

  async markWithdrawalPendingReconciliation(withdrawalId: bigint, reason: string): Promise<any> {
    await this.prisma.$executeRaw`
      UPDATE store_withdrawals
      SET status = 'PENDING_RECONCILIATION', failure_reason = ${reason}, updated_at = NOW()
      WHERE withdrawal_id = ${withdrawalId} AND status = 'PROCESSING'
    `;
    return this.prisma.storeWithdrawal.findUnique({ where: { withdrawalId } });
  }

  async finalizeSucceededWithdrawalTransaction(withdrawalId: bigint, providerPayoutId?: string): Promise<any> {
    return this.prisma.$transaction(async (tx) => {
      const [lockedWithdrawal] = await tx.$queryRaw<Array<{
        withdrawal_id: bigint;
        status: string;
        amount: any;
        wallet_id: bigint;
        withdrawal_code: string;
      }>>`
        SELECT withdrawal_id, status, amount, wallet_id, withdrawal_code
        FROM store_withdrawals
        WHERE withdrawal_id = ${withdrawalId}
        FOR UPDATE
      `;

      if (!lockedWithdrawal) return null;
      if (!['PROCESSING', 'PENDING_RECONCILIATION'].includes(lockedWithdrawal.status)) {
        return tx.storeWithdrawal.findUnique({ where: { withdrawalId } });
      }

      const [wallet] = await tx.$queryRaw<Array<{
        wallet_id: bigint;
        balance: any;
        frozen_balance: any;
      }>>`
        SELECT wallet_id, balance, frozen_balance
        FROM store_wallets
        WHERE wallet_id = ${lockedWithdrawal.wallet_id}
        FOR UPDATE
      `;

      if (!wallet) {
        throw new NotFoundException('VÃ­ khÃ´ng tá»“n táº¡i');
      }
      const amountDec = new Prisma.Decimal(lockedWithdrawal.amount);
      const currentFrozen = new Prisma.Decimal(wallet.frozen_balance || 0);
      if (currentFrozen.lt(amountDec)) {
        throw new ConflictException(
          `Sai lá»‡ch káº¿ toÃ¡n: Sá»‘ dÆ° Ä‘Ã³ng bÄƒng (${currentFrozen.toString()}) nhá» hÆ¡n sá»‘ tiá»n rÃºt (${amountDec.toString()}). Rollback Ä‘á»ƒ báº£o toÃ n dá»¯ liá»‡u tÃ i chÃ­nh.`
        );
      }
      const newFrozen = currentFrozen.minus(amountDec);
      await tx.storeWallet.update({
        where: { walletId: wallet.wallet_id },
        data: { frozenBalance: newFrozen },
      });

      return tx.storeWithdrawal.update({
        where: { withdrawalId },
        data: {
          status: 'SUCCEEDED',
          ...(providerPayoutId ? { providerPayoutId } : {}),
          processedAt: new Date(),
          updatedAt: new Date(),
        },
      });
    });
  }

  async claimPendingWithdrawal(withdrawalId: bigint): Promise<boolean> {
    const count = await this.prisma.$executeRaw`
      UPDATE store_withdrawals 
      SET status = 'PROCESSING', updated_at = NOW() 
      WHERE withdrawal_id = ${withdrawalId} AND status = 'PENDING'
    `;
    return count > 0;
  }

  async refundFailedWithdrawalTransaction(withdrawalId: bigint, reason: string): Promise<any> {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock withdrawal row exclusively
      const [lockedWithdrawal] = await tx.$queryRaw<Array<{
        withdrawal_id: bigint;
        status: string;
        amount: any;
        wallet_id: bigint;
        withdrawal_code: string;
      }>>`
        SELECT withdrawal_id, status, amount, wallet_id, withdrawal_code
        FROM store_withdrawals
        WHERE withdrawal_id = ${withdrawalId}
        FOR UPDATE
      `;

      if (!lockedWithdrawal) return null;

      // 2. Strict status check: allow refund if status is PENDING, PROCESSING, or PENDING_RECONCILIATION
      if (!['PENDING', 'PROCESSING', 'PENDING_RECONCILIATION'].includes(lockedWithdrawal.status)) {
        return tx.storeWithdrawal.findUnique({ where: { withdrawalId } });
      }

      // 3. Anti-double refund: check if WITHDRAWAL_REFUND ledger tx already recorded
      const existingRefundTx = await tx.walletTransaction.findFirst({
        where: {
          walletId: lockedWithdrawal.wallet_id,
          type: 'WITHDRAWAL_REFUND',
          referenceId: lockedWithdrawal.withdrawal_code,
        },
      });

      if (existingRefundTx) {
        return tx.storeWithdrawal.findUnique({ where: { withdrawalId } });
      }

      // Lock wallet row
      const [wallet] = await tx.$queryRaw<Array<{
        wallet_id: bigint;
        balance: any;
        frozen_balance: any;
      }>>`
        SELECT wallet_id, balance, frozen_balance
        FROM store_wallets
        WHERE wallet_id = ${lockedWithdrawal.wallet_id}
        FOR UPDATE
      `;

      if (!wallet) return null;

      const refundAmount = new Prisma.Decimal(lockedWithdrawal.amount);
      const balanceBefore = new Prisma.Decimal(wallet.balance);
      const balanceAfter = balanceBefore.plus(refundAmount);
      const currentFrozen = new Prisma.Decimal(wallet.frozen_balance || 0);
      if (currentFrozen.lt(refundAmount)) {
        throw new ConflictException(
          `Sai lá»‡ch káº¿ toÃ¡n: Sá»‘ dÆ° Ä‘Ã³ng bÄƒng (${currentFrozen.toString()}) nhá» hÆ¡n sá»‘ tiá»n hoÃ n (${refundAmount.toString()}). Rollback Ä‘á»ƒ báº£o toÃ n dá»¯ liá»‡u tÃ i chÃ­nh.`
        );
      }
      const frozenAfter = currentFrozen.minus(refundAmount);

      await tx.storeWallet.update({
        where: { walletId: wallet.wallet_id },
        data: {
          balance: balanceAfter,
          frozenBalance: frozenAfter,
        },
      });

      await tx.walletTransaction.create({
        data: {
          walletId: wallet.wallet_id,
          amount: refundAmount,
          type: 'WITHDRAWAL_REFUND',
          balanceBefore,
          balanceAfter,
          referenceId: lockedWithdrawal.withdrawal_code,
          description: `HoÃ n tiá»n PayOS Payout tháº¥t báº¡i #${lockedWithdrawal.withdrawal_code}: ${reason}`,
        },
      });

      return tx.storeWithdrawal.update({
        where: { withdrawalId },
        data: {
          status: 'FAILED',
          failureReason: reason,
          processedAt: new Date(),
        },
      });
    });
  }

  async getAdminDashboardData(
    dateRange: { fromDate?: Date; toDateExclusive?: Date } = {},
    compareWith?: 'previous-period',
  ) {
    const orderConditions: Prisma.Sql[] = [];
    if (dateRange.fromDate) orderConditions.push(Prisma.sql`o.order_date >= ${dateRange.fromDate}`);
    if (dateRange.toDateExclusive) orderConditions.push(Prisma.sql`o.order_date < ${dateRange.toDateExclusive}`);
    const orderWhere = orderConditions.length ? Prisma.sql`WHERE ${Prisma.join(orderConditions, ' AND ')}` : Prisma.empty;

    const paymentConditions: Prisma.Sql[] = [];
    if (dateRange.fromDate) paymentConditions.push(Prisma.sql`pt.created_at >= ${dateRange.fromDate}`);
    if (dateRange.toDateExclusive) paymentConditions.push(Prisma.sql`pt.created_at < ${dateRange.toDateExclusive}`);
    const paymentWhere = paymentConditions.length ? Prisma.sql`WHERE ${Prisma.join(paymentConditions, ' AND ')}` : Prisma.empty;

    const [
      storeRows,
      userRows,
      orderRows,
      financialRows,
      paymentRows,
      deviceRows,
      rentalRows,
      withdrawalRows,
      verificationRows,
      dlqRows,
    ] = await Promise.all([
      this.prisma.$queryRaw<Array<{ total: number; active: number; pending: number; suspended: number }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE s.status = 'ACTIVE')::int AS active,
          COUNT(*) FILTER (WHERE s.status = 'PENDING')::int AS pending,
          COUNT(*) FILTER (WHERE s.status = 'SUSPENDED')::int AS suspended
        FROM store s
      `),
      this.prisma.$queryRaw<Array<{
        total: number;
        customers: number;
        store_owners: number;
        staff: number;
        admins: number;
        active_users: number;
        suspended_users: number;
      }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM customer_profile cp WHERE cp.user_id = u.user_id))::int AS customers,
          COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM store s WHERE s.owner_user_id = u.user_id))::int AS store_owners,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM platform_memberships pm
            INNER JOIN roles r ON r.role_id = pm.role_id
            WHERE pm.user_id = u.user_id AND pm.status = 'ACTIVE'
              AND r.role_code = 'SYSTEM_STAFF'
          ))::int AS staff,
          COUNT(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM platform_memberships pm
            INNER JOIN roles r ON r.role_id = pm.role_id
            WHERE pm.user_id = u.user_id AND pm.status = 'ACTIVE'
              AND r.role_code IN ('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
          ) OR EXISTS (
            SELECT 1 FROM store_staff ss
            INNER JOIN roles r ON r.role_id = ss.role_id
            WHERE ss.user_id = u.user_id AND ss.status = 'ACTIVE'
              AND r.role_code IN ('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
          ) OR u.username = 'admin' OR u.email = 'admin@smartorder.local')::int AS admins,
          COUNT(*) FILTER (WHERE u.status = 'ACTIVE')::int AS active_users,
          COUNT(*) FILTER (WHERE u.status IN ('SUSPENDED', 'INACTIVE'))::int AS suspended_users
        FROM users u
      `),
      this.prisma.$queryRaw<Array<{
        total: number;
        pending: number;
        preparing: number;
        delivering: number;
        completed: number;
        cancelled: number;
        rejected: number;
      }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE o.order_status = 'PENDING')::int AS pending,
          COUNT(*) FILTER (WHERE o.order_status = 'PREPARING')::int AS preparing,
          COUNT(*) FILTER (WHERE o.order_status IN ('READY_FOR_DELIVERY', 'SHIPPING'))::int AS delivering,
          COUNT(*) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED'))::int AS completed,
          COUNT(*) FILTER (WHERE o.order_status = 'CANCELLED')::int AS cancelled,
          COUNT(*) FILTER (WHERE o.order_status = 'REJECTED')::int AS rejected
        FROM orders o
        ${orderWhere}
      `),
      this.prisma.$queryRaw<Array<{
        gmv: Prisma.Decimal | string | number | null;
        realized_revenue: Prisma.Decimal | string | number | null;
        platform_commission: Prisma.Decimal | string | number | null;
        paid_revenue: Prisma.Decimal | string | number | null;
      }>>(Prisma.sql`
        SELECT
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status NOT IN ('CANCELLED', 'REJECTED')), 0)::numeric AS gmv,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS realized_revenue,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS platform_commission,
          COALESCE((
            SELECT SUM(pt.amount)
            FROM payment_transaction pt
            WHERE pt.status = 'PAID'
              AND NOT EXISTS (
                SELECT 1 FROM orders po
                WHERE po.order_id = pt.order_id
                  AND po.order_status IN ('CANCELLED', 'REJECTED')
              )
            ${dateRange.fromDate ? Prisma.sql`AND pt.created_at >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND pt.created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
          ), 0)::numeric AS paid_revenue
        FROM orders o
        ${orderWhere}
      `),
      this.prisma.$queryRaw<Array<{ pending: number; succeeded: number; failed: number }>>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE pt.status = 'PENDING')::int AS pending,
          COUNT(*) FILTER (WHERE pt.status = 'PAID')::int AS succeeded,
          COUNT(*) FILTER (WHERE pt.status = 'FAILED')::int AS failed
        FROM payment_transaction pt
        ${paymentWhere}
      `),
      this.prisma.$queryRaw<Array<{
        total: number;
        active: number;
        inactive: number;
        low_battery: number;
        unassigned: number;
      }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE b.status = 'ACTIVE')::int AS active,
          COUNT(*) FILTER (WHERE b.status <> 'ACTIVE')::int AS inactive,
          COUNT(*) FILTER (WHERE b.battery_level <= 20)::int AS low_battery,
          COUNT(*) FILTER (WHERE b.customer_id IS NULL OR NOT EXISTS (SELECT 1 FROM button_product bp WHERE bp.button_id = b.button_id))::int AS unassigned
        FROM iot_button b
      `),
      this.prisma.$queryRaw<Array<{
        total: number;
        pending_payment: number;
        active: number;
        expiring_soon: number;
        expired: number;
      }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE br.status = 'PENDING_PAYMENT')::int AS pending_payment,
          COUNT(*) FILTER (WHERE br.status = 'ACTIVE')::int AS active,
          COUNT(*) FILTER (WHERE br.status = 'ACTIVE' AND br.end_date <= NOW() + INTERVAL '7 days')::int AS expiring_soon,
          COUNT(*) FILTER (WHERE br.status = 'EXPIRED' OR (br.status = 'ACTIVE' AND br.end_date < NOW()))::int AS expired
        FROM button_rentals br
      `),
      this.prisma.$queryRaw<Array<{
        pending: number;
        processing: number;
        completed: number;
        rejected: number;
        failed: number;
      }>>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE sw.status = 'PENDING')::int AS pending,
          COUNT(*) FILTER (WHERE sw.status IN ('PROCESSING', 'PENDING_RECONCILIATION'))::int AS processing,
          COUNT(*) FILTER (WHERE sw.status IN ('SUCCEEDED', 'COMPLETED'))::int AS completed,
          COUNT(*) FILTER (WHERE sw.status = 'REJECTED')::int AS rejected,
          COUNT(*) FILTER (WHERE sw.status = 'FAILED')::int AS failed
        FROM store_withdrawals sw
      `),
      this.prisma.$queryRaw<Array<{ pending_bank_verification: number; pending_kyc: number }>>(Prisma.sql`
        SELECT
          (SELECT COUNT(*)::int FROM store_bank_accounts sba WHERE sba.verification_status = 'PENDING') AS pending_bank_verification,
          (SELECT COUNT(*)::int FROM identity_verification_sessions iv WHERE iv.status IN ('PENDING', 'IN_REVIEW') AND iv.deleted_at IS NULL) AS pending_kyc
      `),
      this.prisma.$queryRaw<Array<{ unresolved_count: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS unresolved_count
        FROM dead_letter_jobs dlj
        WHERE dlj.status = 'DEAD'
      `),
    ]);

    const s = storeRows[0] || { total: 0, active: 0, pending: 0, suspended: 0 };
    const u = userRows[0] || { total: 0, customers: 0, store_owners: 0, staff: 0, admins: 0, active_users: 0, suspended_users: 0 };
    const o = orderRows[0] || { total: 0, pending: 0, preparing: 0, delivering: 0, completed: 0, cancelled: 0, rejected: 0 };
    const fin = financialRows[0] || { gmv: 0, realized_revenue: 0, platform_commission: 0, paid_revenue: 0 };
    const pay = paymentRows[0] || { pending: 0, succeeded: 0, failed: 0 };
    const dev = deviceRows[0] || { total: 0, active: 0, inactive: 0, low_battery: 0, unassigned: 0 };
    const rent = rentalRows[0] || { total: 0, pending_payment: 0, active: 0, expiring_soon: 0, expired: 0 };
    const w = withdrawalRows[0] || { pending: 0, processing: 0, completed: 0, rejected: 0, failed: 0 };
    const v = verificationRows[0] || { pending_bank_verification: 0, pending_kyc: 0 };
    const dlq = dlqRows[0]?.unresolved_count || 0;

    const toNumber = (val: unknown) => Number(val || 0);

    const alerts: Array<{ code: string; message: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; count: number }> = [];
    if (s.pending > 0) {
      alerts.push({ code: 'PENDING_STORE_APPROVAL', message: `CÃ³ ${s.pending} cá»­a hÃ ng má»›i Ä‘ang chá» phÃª duyá»‡t`, severity: 'WARNING', count: s.pending });
    }
    if (w.pending > 0) {
      alerts.push({ code: 'PENDING_WITHDRAWAL', message: `CÃ³ ${w.pending} yÃªu cáº§u rÃºt tiá»n Ä‘ang chá» xá»­ lÃ½`, severity: 'WARNING', count: w.pending });
    }
    if (w.failed > 0) {
      alerts.push({ code: 'FAILED_WITHDRAWAL', message: `CÃ³ ${w.failed} yÃªu cáº§u rÃºt tiá»n bá»‹ tháº¥t báº¡i`, severity: 'CRITICAL', count: w.failed });
    }
    if (dlq > 0) {
      alerts.push({ code: 'DLQ_UNRESOLVED', message: `CÃ³ ${dlq} tÃ¡c vá»¥ hÃ ng Ä‘á»£i (DLQ) bá»‹ lá»—i chÆ°a xá»­ lÃ½`, severity: 'CRITICAL', count: dlq });
    }
    if (v.pending_kyc > 0) {
      alerts.push({ code: 'PENDING_KYC', message: `CÃ³ ${v.pending_kyc} há»“ sÆ¡ xÃ¡c thá»±c eKYC chá» duyá»‡t`, severity: 'INFO', count: v.pending_kyc });
    }

    let comparison = null;
    if (compareWith === 'previous-period' && dateRange.fromDate && dateRange.toDateExclusive) {
      const durationMs = dateRange.toDateExclusive.getTime() - dateRange.fromDate.getTime();
      const prevTo = new Date(dateRange.fromDate.getTime());
      const prevFrom = new Date(prevTo.getTime() - durationMs);
      const prevRows = await this.prisma.$queryRaw<Array<{
        total_orders: number;
        gmv: any;
        realized_revenue: any;
        commission: any;
      }>>(Prisma.sql`
        SELECT
          COUNT(*)::int AS total_orders,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status NOT IN ('CANCELLED', 'REJECTED')), 0)::numeric AS gmv,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS realized_revenue,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS commission
        FROM orders o
        WHERE o.order_date >= ${prevFrom} AND o.order_date < ${prevTo}
      `);
      const prev = prevRows[0];
      const prevGmv = toNumber(prev?.gmv);
      const prevOrders = toNumber(prev?.total_orders);
      const prevRealized = toNumber(prev?.realized_revenue);

      const curGmv = toNumber(fin.gmv);
      const curOrders = toNumber(o.total);
      const curRealized = toNumber(fin.realized_revenue);

      comparison = {
        previousPeriod: { fromDate: prevFrom.toISOString(), toDate: prevTo.toISOString() },
        ordersGrowth: prevOrders > 0 ? Number((((curOrders - prevOrders) / prevOrders) * 100).toFixed(2)) : 0,
        gmvGrowth: prevGmv > 0 ? Number((((curGmv - prevGmv) / prevGmv) * 100).toFixed(2)) : 0,
        realizedGrowth: prevRealized > 0 ? Number((((curRealized - prevRealized) / prevRealized) * 100).toFixed(2)) : 0,
      };
    }

    return {
      stores: {
        total: toNumber(s.total),
        active: toNumber(s.active),
        pending: toNumber(s.pending),
        suspended: toNumber(s.suspended),
      },
      users: {
        total: toNumber(u.total),
        customers: toNumber(u.customers),
        storeOwners: toNumber(u.store_owners),
        staff: toNumber(u.staff),
        admins: toNumber(u.admins),
        activeUsers: toNumber(u.active_users),
        suspendedUsers: toNumber(u.suspended_users),
      },
      orders: {
        total: toNumber(o.total),
        pending: toNumber(o.pending),
        preparing: toNumber(o.preparing),
        delivering: toNumber(o.delivering),
        completed: toNumber(o.completed),
        cancelled: toNumber(o.cancelled),
        rejected: toNumber(o.rejected),
      },
      financials: {
        gmv: toNumber(fin.gmv),
        realizedRevenue: toNumber(fin.realized_revenue),
        platformCommission: toNumber(fin.platform_commission),
        paidRevenue: toNumber(fin.paid_revenue),
      },
      payments: {
        pending: toNumber(pay.pending),
        succeeded: toNumber(pay.succeeded),
        failed: toNumber(pay.failed),
      },
      devices: {
        total: toNumber(dev.total),
        active: toNumber(dev.active),
        inactive: toNumber(dev.inactive),
        lowBattery: toNumber(dev.low_battery),
        unassigned: toNumber(dev.unassigned),
      },
      rentals: {
        total: toNumber(rent.total),
        pendingPayment: toNumber(rent.pending_payment),
        active: toNumber(rent.active),
        expiringSoon: toNumber(rent.expiring_soon),
        expired: toNumber(rent.expired),
      },
      withdrawals: {
        pending: toNumber(w.pending),
        processing: toNumber(w.processing),
        completed: toNumber(w.completed),
        rejected: toNumber(w.rejected),
        failed: toNumber(w.failed),
      },
      verifications: {
        pendingBankVerification: toNumber(v.pending_bank_verification),
        pendingKyc: toNumber(v.pending_kyc),
      },
      dlq: {
        unresolvedCount: dlq,
      },
      alerts,
      comparison,
    };
  }

  async getAdminRevenueAnalytics(
    dateRange: { fromDate?: Date; toDateExclusive?: Date } = {},
    groupBy: 'day' | 'week' | 'month' = 'day',
  ) {
    const orderConditions: Prisma.Sql[] = [];
    if (dateRange.fromDate) orderConditions.push(Prisma.sql`o.order_date >= ${dateRange.fromDate}`);
    if (dateRange.toDateExclusive) orderConditions.push(Prisma.sql`o.order_date < ${dateRange.toDateExclusive}`);
    const orderWhere = orderConditions.length ? Prisma.sql`WHERE ${Prisma.join(orderConditions, ' AND ')}` : Prisma.empty;

    const periodExpression: Record<'day' | 'week' | 'month', Prisma.Sql> = {
      day: Prisma.sql`to_char(date_trunc('day', o.order_date AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')`,
      week: Prisma.sql`to_char(date_trunc('week', o.order_date AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'IYYY-"W"IW')`,
      month: Prisma.sql`to_char(date_trunc('month', o.order_date AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM')`,
    };

    const toNumber = (val: unknown) => Number(val || 0);

    const [timeline, rentalRevenueRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{
        period: string;
        gmv: any;
        realized_revenue: any;
        platform_commission: any;
        total_orders: number;
      }>>(Prisma.sql`
        SELECT
          ${periodExpression[groupBy]} AS period,
          COUNT(*)::int AS total_orders,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status NOT IN ('CANCELLED', 'REJECTED')), 0)::numeric AS gmv,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS realized_revenue,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS platform_commission
        FROM orders o
        ${orderWhere}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
      this.prisma.$queryRaw<Array<{ total_rent_amount: any; total_deposit: any }>>(Prisma.sql`
        SELECT
          COALESCE(SUM(br.total_rent_amount), 0)::numeric AS total_rent_amount,
          COALESCE(SUM(br.deposit_amount), 0)::numeric AS total_deposit
        FROM button_rentals br
        WHERE br.status = 'ACTIVE'
      `),
    ]);

    const rent = rentalRevenueRows[0] || { total_rent_amount: 0, total_deposit: 0 };

    return {
      timeline: timeline.map((t) => ({
        period: t.period,
        gmv: toNumber(t.gmv),
        realizedRevenue: toNumber(t.realized_revenue),
        platformCommission: toNumber(t.platform_commission),
        totalOrders: toNumber(t.total_orders),
      })),
      rentalRevenue: {
        activeRentAmount: toNumber(rent.total_rent_amount),
        activeDepositAmount: toNumber(rent.total_deposit),
      },
    };
  }

  async getAdminGrowthAnalytics(
    dateRange: { fromDate?: Date; toDateExclusive?: Date } = {},
    groupBy: 'day' | 'week' | 'month' = 'day',
  ) {
    const periodExpression: Record<'day' | 'week' | 'month', Prisma.Sql> = {
      day: Prisma.sql`to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD')`,
      week: Prisma.sql`to_char(date_trunc('week', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'IYYY-"W"IW')`,
      month: Prisma.sql`to_char(date_trunc('month', created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM')`,
    };

    const toNumber = (val: unknown) => Number(val || 0);

    const [storeSignups, userSignups] = await Promise.all([
      this.prisma.$queryRaw<Array<{ period: string; count: number }>>(Prisma.sql`
        SELECT
          ${periodExpression[groupBy]} AS period,
          COUNT(*)::int AS count
        FROM store
        WHERE 1=1
          ${dateRange.fromDate ? Prisma.sql`AND created_at >= ${dateRange.fromDate}` : Prisma.empty}
          ${dateRange.toDateExclusive ? Prisma.sql`AND created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
      this.prisma.$queryRaw<Array<{ period: string; count: number }>>(Prisma.sql`
        SELECT
          ${periodExpression[groupBy]} AS period,
          COUNT(*)::int AS count
        FROM users
        WHERE 1=1
          ${dateRange.fromDate ? Prisma.sql`AND created_at >= ${dateRange.fromDate}` : Prisma.empty}
          ${dateRange.toDateExclusive ? Prisma.sql`AND created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
    ]);

    return {
      newStoresTimeline: storeSignups.map((s) => ({ period: s.period, newStores: toNumber(s.count) })),
      newUsersTimeline: userSignups.map((u) => ({ period: u.period, newUsers: toNumber(u.count) })),
    };
  }

  async getAdminOperationsAnalytics() {
    const toNumber = (val: unknown) => Number(val || 0);

    const [pendingStores, failedWithdrawals, dlqJobs] = await Promise.all([
      this.prisma.store.findMany({
        where: { status: 'PENDING' },
        take: 10,
        select: {
          storeId: true,
          name: true,
          code: true,
          phone: true,
          email: true,
          createdAt: true,
        },
      }),
      this.prisma.$queryRaw<Array<{
        id: bigint;
        store_id: bigint;
        amount: any;
        failure_reason: string;
        created_at: Date;
      }>>(Prisma.sql`
        SELECT sw.withdrawal_id AS id, sw.store_id, sw.amount, sw.failure_reason, sw.created_at
        FROM store_withdrawals sw
        WHERE sw.status = 'FAILED'
        ORDER BY sw.created_at DESC
        LIMIT 10
      `),
      this.prisma.$queryRaw<Array<{
        id: string;
        queue_name: string;
        job_name: string;
        attempts_made: number;
        failed_reason: string;
        failed_at: Date;
      }>>(Prisma.sql`
        SELECT dlj.id, dlj.queue_name, dlj.job_name, dlj.attempts_made, dlj.failed_reason, dlj.failed_at
        FROM dead_letter_jobs dlj
        WHERE dlj.status = 'DEAD'
        ORDER BY dlj.failed_at DESC
        LIMIT 10
      `),
    ]);

    return {
      pendingStoreApprovals: pendingStores.map((s) => ({
        storeId: s.storeId.toString(),
        name: s.name,
        code: s.code,
        phone: s.phone,
        email: s.email,
        createdAt: s.createdAt,
      })),
      failedWithdrawals: failedWithdrawals.map((w) => ({
        id: w.id.toString(),
        storeId: w.store_id?.toString() || null,
        amount: toNumber(w.amount),
        failureReason: w.failure_reason,
        createdAt: w.created_at,
      })),
      deadLetterJobs: dlqJobs.map((j) => ({
        id: j.id,
        queueName: j.queue_name,
        jobName: j.job_name,
        attemptsMade: toNumber(j.attempts_made),
        failedReason: j.failed_reason,
        failedAt: j.failed_at,
      })),
    };
  }

  async getAdminStoresLeaderboard(options: { page?: number; pageSize?: number; sortBy?: string; sortOrder?: string } = {}) {
    const page = Math.max(options.page || 1, 1);
    const pageSize = Math.min(options.pageSize || 20, 100);
    const offset = (page - 1) * pageSize;
    const sortField = options.sortBy === 'orders' ? 'completed_orders' : options.sortBy === 'commission' ? 'commission_generated' : 'gmv';
    const sortDir = options.sortOrder?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const toNumber = (val: unknown) => Number(val || 0);

    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{
        store_id: bigint;
        store_name: string;
        store_code: string;
        status: string;
        gmv: any;
        realized_revenue: any;
        commission_generated: any;
        completed_orders: number;
        active_buttons: number;
      }>>(Prisma.sql`
        SELECT
          s.store_id,
          s.name AS store_name,
          s.code AS store_code,
          s.status,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status NOT IN ('CANCELLED', 'REJECTED')), 0)::numeric AS gmv,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS realized_revenue,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS commission_generated,
          COUNT(o.order_id) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED'))::int AS completed_orders,
          (SELECT COUNT(*)::int FROM iot_button b WHERE b.store_id = s.store_id AND b.status = 'ACTIVE') AS active_buttons
        FROM store s
        LEFT JOIN orders o ON o.store_id = s.store_id
        GROUP BY s.store_id, s.name, s.code, s.status
        ORDER BY ${Prisma.raw(sortField)} ${Prisma.raw(sortDir)}
        LIMIT ${pageSize} OFFSET ${offset}
      `),
      this.prisma.store.count(),
    ]);

    return {
      stores: rows.map((r) => ({
        storeId: r.store_id.toString(),
        storeName: r.store_name,
        storeCode: r.store_code,
        status: r.status,
        gmv: toNumber(r.gmv),
        realizedRevenue: toNumber(r.realized_revenue),
        commissionGenerated: toNumber(r.commission_generated),
        completedOrders: toNumber(r.completed_orders),
        activeButtons: toNumber(r.active_buttons),
      })),
      pagination: {
        page,
        pageSize,
        totalItems: countRows,
        totalPages: Math.ceil(countRows / pageSize),
      },
    };
  }

  async getAdminCashflowData(
    dateRange: CashflowDateRange = {},
    groupBy: CashflowGroupBy = 'month',
  ) {
    const n = (v: unknown) => Number(v || 0);
    const rangeFilter = (col: string) => {
      const c = Prisma.raw(col);
      return Prisma.sql`
        ${dateRange.fromDate ? Prisma.sql`AND ${c} >= ${dateRange.fromDate}` : Prisma.empty}
        ${dateRange.toDateExclusive ? Prisma.sql`AND ${c} < ${dateRange.toDateExclusive}` : Prisma.empty}
      `;
    };

    const receiptPeriod = buildCashflowPeriodSql('por.received_at', groupBy);
    const billingPeriod = buildCashflowPeriodSql('bpr.received_at', groupBy);
    const storeVerifyInPeriod = buildCashflowPeriodSql('sbir.received_at', groupBy);
    const custVerifyInPeriod = buildCashflowPeriodSql('cbit.received_at', groupBy);

    const wdrPeriod = buildCashflowPeriodSql('sw.processed_at', groupBy);
    const orderRefundPeriod = buildCashflowPeriodSql('pro.refunded_at', groupBy);
    const depRefundPeriod = buildCashflowPeriodSql('dr.refunded_at', groupBy);
    const storeVerifyOutPeriod = buildCashflowPeriodSql('sbro.refunded_at', groupBy);
    const custVerifyOutPeriod = buildCashflowPeriodSql('cbro.refunded_at', groupBy);

    const [
      orderReceiptRows,
      billingReceiptRows,
      storeVerifyInRows,
      custVerifyInRows,
      internalLedgerRows,
      commissionRows,
      rentalFeeRows,
      deductionRows,
      codCollectedRows,
      wdrOutRows,
      orderRefundOutRows,
      depRefundOutRows,
      storeVerifyOutRows,
      custVerifyOutRows,
      billingOverpayRows,
      pendingSnapshotRows,
      timelineInRows,
      timelineOutRows,
    ] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(por.amount), 0)::numeric AS total_amount,
          COALESCE(SUM(por.amount) FILTER (WHERE por.classification = 'ORDER_PAYMENT'), 0)::numeric AS valid_amount,
          COALESCE(SUM(por.amount) FILTER (WHERE por.classification IN ('EXCESS_DUPLICATE', 'LATE_CANCELLED_OR_COD')), 0)::numeric AS excess_or_late_amount
        FROM payment_order_receipts por
        WHERE 1=1 ${rangeFilter('por.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(bpr.amount), 0)::numeric AS total_amount
        FROM billing_payment_receipts bpr
        WHERE 1=1 ${rangeFilter('bpr.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(sbir.amount), 0)::numeric AS total_amount
        FROM store_bank_inbound_receipts sbir
        WHERE 1=1 ${rangeFilter('sbir.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(cbit.amount), 0)::numeric AS total_amount
        FROM customer_bank_inbound_transactions cbit
        WHERE cbit.merged_into_inbound_id IS NULL
          AND cbit.match_decision <> 'MERGED_INTO_CONFIRMED'
          ${rangeFilter('cbit.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(wt.amount) FILTER (WHERE wt.type = 'ORDER_REVENUE' AND wt.amount > 0), 0)::numeric AS order_revenue_credited,
          COALESCE(SUM(ABS(wt.amount)) FILTER (WHERE wt.type = 'SUBSCRIPTION_PAYMENT'), 0)::numeric AS subscription_paid_wallet,
          COALESCE(SUM(ABS(wt.amount)) FILTER (WHERE wt.type = 'RENTAL_CASH_COLLECTION_OFFSET'), 0)::numeric AS store_cash_offset
        FROM wallet_transactions wt
        WHERE 1=1 ${rangeFilter('wt.created_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS commission_total,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED') AND o.payment_method <> 'COD'), 0)::numeric AS commission_payos,
          COALESCE(SUM(o.commission_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED') AND o.payment_method = 'COD'), 0)::numeric AS commission_cod,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED') AND o.payment_method = 'COD'), 0)::numeric AS cod_collected
        FROM orders o
        WHERE 1=1 ${rangeFilter('COALESCE(o.delivered_at, o.completed_at, o.updated_at)')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(bcl.amount) FILTER (WHERE bc.purpose LIKE 'STORE_SUBSCRIPTION%' AND bcl.line_type = 'STORE_SUBSCRIPTION'), 0)::numeric AS sub_fee_payos,
          COALESCE(SUM(bcl.amount) FILTER (WHERE bc.target_type = 'RENTAL' AND bc.payer_store_id IS NULL AND bcl.line_type IN ('RENT', 'STORE_RENT')), 0)::numeric AS rental_fee_customer,
          COALESCE(SUM(bcl.amount) FILTER (WHERE bc.target_type = 'RENTAL' AND bc.payer_store_id IS NOT NULL AND bcl.line_type IN ('RENT', 'STORE_RENT')), 0)::numeric AS rental_fee_store
        FROM billing_payment_receipts bpr
        INNER JOIN billing_charges bc ON bc.charge_id = bpr.charge_id
        INNER JOIN billing_charge_lines bcl ON bcl.charge_id = bc.charge_id
        WHERE bpr.classification = 'SETTLEMENT_RECEIPT'
          ${rangeFilter('bpr.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(dr.deduction_amount) FILTER (WHERE dr.status = 'REFUNDED'), 0)::numeric AS deposit_deductions
        FROM deposit_refunds dr
        WHERE 1=1 ${rangeFilter('dr.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(scr.amount), 0)::numeric AS rental_cash_collected
        FROM store_cash_receipts scr
        WHERE 1=1 ${rangeFilter('scr.created_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(sw.amount), 0)::numeric AS succeeded_amount
        FROM store_withdrawals sw
        WHERE sw.status = 'SUCCEEDED' ${rangeFilter('sw.processed_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(pro.refund_amount), 0)::numeric AS settled_amount
        FROM payment_refund_obligations pro
        WHERE pro.status = 'SETTLED' ${rangeFilter('pro.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(dr.amount), 0)::numeric AS refunded_amount
        FROM deposit_refunds dr
        WHERE dr.status = 'REFUNDED' ${rangeFilter('dr.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(sbro.refund_amount), 0)::numeric AS refunded_amount
        FROM store_bank_refund_obligations sbro
        WHERE sbro.refund_status = 'REFUNDED' ${rangeFilter('sbro.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(cbro.refund_amount), 0)::numeric AS refunded_amount
        FROM customer_bank_refund_obligations cbro
        WHERE cbro.refund_status = 'REFUNDED' ${rangeFilter('cbro.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(boo.amount), 0)::numeric AS total_amount,
          COALESCE(SUM(boo.amount) FILTER (WHERE boo.status = 'PENDING_RECONCILIATION'), 0)::numeric AS open_amount,
          COALESCE(SUM(boo.amount) FILTER (WHERE boo.status = 'RESOLVED'), 0)::numeric AS resolved_amount
        FROM billing_overpayment_obligations boo
        WHERE 1=1 ${rangeFilter('boo.created_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          (SELECT COALESCE(SUM(balance), 0)::numeric FROM store_wallets) AS wallets_available,
          (SELECT COALESCE(SUM(frozen_balance), 0)::numeric FROM store_wallets) AS wallets_frozen,
          (SELECT COALESCE(SUM(held_amount), 0)::numeric FROM rental_deposits) AS deposits_held,
          (SELECT COALESCE(SUM(refund_reserved_amount), 0)::numeric FROM rental_deposits) AS deposits_refund_reserved,
          (SELECT COALESCE(SUM(refund_amount), 0)::numeric FROM payment_refund_obligations WHERE status IN ('PENDING_RECIPIENT_VERIFICATION', 'READY_FOR_PAYOUT', 'PROCESSING_PAYOUT', 'PENDING_RECONCILIATION')) AS order_refunds_pending,
          (SELECT COALESCE(SUM(refund_amount), 0)::numeric FROM store_bank_refund_obligations WHERE refund_status IN ('PENDING_REFUND', 'PROCESSING_REFUND', 'PENDING_RECONCILIATION')) AS store_verify_pending,
          (SELECT COALESCE(SUM(refund_amount), 0)::numeric FROM customer_bank_refund_obligations WHERE refund_status IN ('PENDING_REFUND', 'PROCESSING_REFUND', 'PENDING_RECONCILIATION', 'PENDING_MANUAL_REFUND')) AS cust_verify_pending,
          (SELECT COALESCE(SUM(amount), 0)::numeric FROM billing_overpayment_obligations WHERE status = 'PENDING_RECONCILIATION') AS billing_overpay_open,
          (SELECT COALESCE(SUM(amount), 0)::numeric FROM store_withdrawals WHERE status = 'PENDING_RECONCILIATION') AS payouts_pending_recon
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT period, COALESCE(SUM(cash_in), 0)::numeric AS cash_in FROM (
          SELECT ${receiptPeriod} AS period, por.amount AS cash_in FROM payment_order_receipts por WHERE 1=1 ${rangeFilter('por.received_at')}
          UNION ALL
          SELECT ${billingPeriod} AS period, bpr.amount AS cash_in FROM billing_payment_receipts bpr WHERE 1=1 ${rangeFilter('bpr.received_at')}
          UNION ALL
          SELECT ${storeVerifyInPeriod} AS period, sbir.amount AS cash_in FROM store_bank_inbound_receipts sbir WHERE 1=1 ${rangeFilter('sbir.received_at')}
          UNION ALL
          SELECT ${custVerifyInPeriod} AS period, cbit.amount AS cash_in FROM customer_bank_inbound_transactions cbit WHERE cbit.merged_into_inbound_id IS NULL AND cbit.match_decision <> 'MERGED_INTO_CONFIRMED' ${rangeFilter('cbit.received_at')}
        ) t GROUP BY period ORDER BY period ASC
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT period, COALESCE(SUM(cash_out), 0)::numeric AS cash_out FROM (
          SELECT ${wdrPeriod} AS period, sw.amount AS cash_out FROM store_withdrawals sw WHERE sw.status = 'SUCCEEDED' ${rangeFilter('sw.processed_at')}
          UNION ALL
          SELECT ${orderRefundPeriod} AS period, pro.refund_amount AS cash_out FROM payment_refund_obligations pro WHERE pro.status = 'SETTLED' ${rangeFilter('pro.refunded_at')}
          UNION ALL
          SELECT ${depRefundPeriod} AS period, dr.amount AS cash_out FROM deposit_refunds dr WHERE dr.status = 'REFUNDED' ${rangeFilter('dr.refunded_at')}
          UNION ALL
          SELECT ${storeVerifyOutPeriod} AS period, sbro.refund_amount AS cash_out FROM store_bank_refund_obligations sbro WHERE sbro.refund_status = 'REFUNDED' ${rangeFilter('sbro.refunded_at')}
          UNION ALL
          SELECT ${custVerifyOutPeriod} AS period, cbro.refund_amount AS cash_out FROM customer_bank_refund_obligations cbro WHERE cbro.refund_status = 'REFUNDED' ${rangeFilter('cbro.refunded_at')}
        ) t GROUP BY period ORDER BY period ASC
      `),
    ]);

    const ordIn = orderReceiptRows[0] || {};
    const orderPayosReceiptsTotal = n(ordIn.total_amount);
    const billingPayosReceiptsTotal = n(billingReceiptRows[0]?.total_amount);
    const storeBankVerifyInboundTotal = n(storeVerifyInRows[0]?.total_amount);
    const customerBankVerifyInboundTotal = n(custVerifyInRows[0]?.total_amount);
    const totalRealCashInflow =
      orderPayosReceiptsTotal + billingPayosReceiptsTotal + storeBankVerifyInboundTotal + customerBankVerifyInboundTotal;

    const il = internalLedgerRows[0] || {};
    const subscriptionPaidByWallet = n(il.subscription_paid_wallet);
    const cm = commissionRows[0] || {};
    const rf = rentalFeeRows[0] || {};
    const subFeeTotal = n(rf.sub_fee_payos) + subscriptionPaidByWallet;
    const rentalFeeCustomer = n(rf.rental_fee_customer);
    const rentalFeeStore = n(rf.rental_fee_store);
    const depositDeductions = n(deductionRows[0]?.deposit_deductions);
    const commissionTotal = n(cm.commission_total);

    const codCollectedByStores = n(cm.cod_collected);
    const rentalCashCollectedByStores = n(codCollectedRows[0]?.rental_cash_collected);

    const storeWithdrawalsSucceeded = n(wdrOutRows[0]?.succeeded_amount);
    const orderRefundsSettled = n(orderRefundOutRows[0]?.settled_amount);
    const depositRefundsSucceeded = n(depRefundOutRows[0]?.refunded_amount);
    const storeBankVerifyRefunded = n(storeVerifyOutRows[0]?.refunded_amount);
    const customerBankVerifyRefunded = n(custVerifyOutRows[0]?.refunded_amount);
    const totalRealCashOutflow =
      storeWithdrawalsSucceeded + orderRefundsSettled + depositRefundsSucceeded + storeBankVerifyRefunded + customerBankVerifyRefunded;

    const bo = billingOverpayRows[0] || {};
    const po = pendingSnapshotRows[0] || {};

    const pMap = new Map<string, { period: string; realCashInflow: number; realCashOutflow: number }>();
    for (const r of timelineInRows) {
      pMap.set(r.period, { period: r.period, realCashInflow: n(r.cash_in), realCashOutflow: 0 });
    }
    for (const r of timelineOutRows) {
      const cur = pMap.get(r.period) || { period: r.period, realCashInflow: 0, realCashOutflow: 0 };
      cur.realCashOutflow = n(r.cash_out);
      pMap.set(r.period, cur);
    }

    return {
      realCashInflow: {
        orderPayosReceiptsTotal,
        orderPayosValidAmount: n(ordIn.valid_amount),
        orderPayosExcessAmount: n(ordIn.excess_or_late_amount),
        billingPayosReceiptsTotal,
        storeBankVerifyInboundTotal,
        customerBankVerifyInboundTotal,
        totalRealCashInflow,
      },
      internalLedgerMovements: {
        orderRevenueCreditedToWallets: n(il.order_revenue_credited),
        subscriptionPaidByWallet,
        storeCashWalletOffset: n(il.store_cash_offset),
      },
      platformRevenue: {
        commissionTotal,
        commissionFromPayos: n(cm.commission_payos),
        commissionFromCod: n(cm.commission_cod),
        subscriptionFeeTotal: subFeeTotal,
        rentalFeeCustomer,
        rentalFeeStore,
        depositDeductions,
        totalPlatformRevenue: commissionTotal + subFeeTotal + rentalFeeCustomer + rentalFeeStore + depositDeductions,
      },
      storeCashCollected: {
        codCollectedByStores,
        rentalCashCollectedByStores,
        totalStoreCashCollected: codCollectedByStores + rentalCashCollectedByStores,
      },
      realCashOutflow: {
        storeWithdrawalsSucceeded,
        orderRefundsSettled,
        depositRefundsSucceeded,
        storeBankVerifyRefunded,
        customerBankVerifyRefunded,
        totalRealCashOutflow,
      },
      billingOverpayment: {
        totalAmount: n(bo.total_amount),
        openAmount: n(bo.open_amount),
        resolvedObligationsAmount: n(bo.resolved_amount),
        actualPayoutAmount: 0,
      },
      pendingObligations: {
        storeWalletsAvailable: n(po.wallets_available),
        storeWalletsFrozen: n(po.wallets_frozen),
        rentalDepositsHeld: n(po.deposits_held),
        rentalDepositsRefundReserved: n(po.deposits_refund_reserved),
        orderRefundsPending: n(po.order_refunds_pending),
        storeBankVerifyPendingRefund: n(po.store_verify_pending),
        customerBankVerifyPendingRefund: n(po.cust_verify_pending),
        billingOverpaymentOpen: n(po.billing_overpay_open),
        payoutsPendingReconciliation: n(po.payouts_pending_recon),
      },
      timeline: Array.from(pMap.values()).sort((a, b) => a.period.localeCompare(b.period)),
    };
  }

  async getAdminReconciliation(
    type: string,
    options: { page?: number; pageSize?: number; status?: string } = {},
  ) {
    const page = Math.max(1, Number(options.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize) || 20));
    const offset = (page - 1) * pageSize;
    const n = (v: unknown) => Number(v || 0);

    if (type === 'orders') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT o.order_id::text, o.order_code, o.order_status, o.payment_status, o.payment_method,
                 o.store_id::text, s.name AS store_name,
                 o.total_amount::numeric, o.commission_amount::numeric, o.net_amount::numeric,
                 EXISTS (SELECT 1 FROM payment_order_receipts por WHERE por.order_id = o.order_id) AS has_receipt,
                 EXISTS (
                   SELECT 1 FROM wallet_transactions wt
                   INNER JOIN store_wallets w ON w.wallet_id = wt.wallet_id
                   WHERE w.store_id = o.store_id AND wt.type = 'ORDER_REVENUE'
                     AND wt.reference_id = ('ORDER:' || o.order_id::text)
                 ) AS credited_to_wallet,
                 o.order_date
          FROM orders o
          LEFT JOIN store s ON s.store_id = o.store_id
          ORDER BY o.order_date DESC, o.order_id DESC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM orders`),
      ]);
      return {
        items: rows.map((r) => ({
          ...r,
          orderId: r.order_id,
          orderCode: r.order_code,
          orderStatus: r.order_status,
          paymentStatus: r.payment_status,
          paymentMethod: r.payment_method,
          storeId: r.store_id,
          storeName: r.store_name || (r.store_id ? `Cửa hàng #${r.store_id}` : null),
          orderDate: r.order_date,
          createdAt: r.order_date,
          hasReceipt: Boolean(r.has_receipt),
          creditedToWallet: Boolean(r.credited_to_wallet),
          totalAmount: n(r.total_amount),
          commissionAmount: n(r.commission_amount),
          netAmount: n(r.net_amount),
        })),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    if (type === 'wallets') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT w.wallet_id::text, w.store_id::text, s.name AS store_name, w.balance::numeric, w.frozen_balance::numeric,
                 COALESCE((SELECT SUM(wt.amount) FROM wallet_transactions wt WHERE wt.wallet_id = w.wallet_id), 0)::numeric AS ledger_sum
          FROM store_wallets w INNER JOIN store s ON s.store_id = w.store_id
          ORDER BY w.wallet_id ASC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM store_wallets`),
      ]);
      return {
        items: rows.map((r) => ({
          walletId: r.wallet_id,
          storeId: r.store_id,
          storeName: r.store_name,
          balance: n(r.balance),
          frozenBalance: n(r.frozen_balance),
          ledgerSum: n(r.ledger_sum),
          discrepancy: Number((n(r.balance) - n(r.ledger_sum)).toFixed(2)),
        })),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    if (type === 'deposits') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT rd.deposit_id::text, rd.rental_id::text, br.rental_code, br.status AS rental_status, br.created_at,
                 rd.collected_amount::numeric, rd.held_amount::numeric, rd.refund_reserved_amount::numeric,
                 rd.refunded_amount::numeric, rd.deducted_amount::numeric
          FROM rental_deposits rd INNER JOIN button_rentals br ON br.rental_id = rd.rental_id
          ORDER BY rd.deposit_id DESC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM rental_deposits`),
      ]);
      return {
        items: rows.map((r) => ({
          depositId: r.deposit_id,
          rentalId: r.rental_id,
          rentalCode: r.rental_code,
          amount: n(r.collected_amount),
          status: r.rental_status,
          createdAt: r.created_at,
          collectedAmount: n(r.collected_amount),
          heldAmount: n(r.held_amount),
          refundReservedAmount: n(r.refund_reserved_amount),
          refundedAmount: n(r.refunded_amount),
          deductedAmount: n(r.deducted_amount),
        })),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    if (type === 'payouts') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT sw.withdrawal_id::text, sw.store_id::text, sw.amount::numeric, sw.status, sw.bank_account_masked,
                 sw.failure_reason, sw.processed_at, sw.created_at
          FROM store_withdrawals sw
          ORDER BY sw.created_at DESC, sw.withdrawal_id DESC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM store_withdrawals`),
      ]);
      return {
        items: rows.map((r) => {
          const amt = n(r.amount);
          const done = ['COMPLETED', 'PAID', 'SUCCEEDED', 'SUCCESS'].includes(String(r.status || '').toUpperCase());
          return {
            ...r,
            withdrawalId: r.withdrawal_id,
            storeId: r.store_id,
            referenceId: `WD-${r.withdrawal_id}`,
            amount: amt,
            requestedAmount: amt,
            transferredAmount: done ? amt : 0,
            bankAccountMasked: r.bank_account_masked,
            failureReason: r.failure_reason,
            processedAt: r.processed_at,
            createdAt: r.created_at,
          };
        }),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    if (type === 'overpayments') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT boo.id::text, bpr.charge_id::text, boo.receipt_id::text, boo.amount::numeric, boo.status, boo.resolution_note, boo.created_at
          FROM billing_overpayment_obligations boo
          INNER JOIN billing_payment_receipts bpr ON bpr.id = boo.receipt_id
          ORDER BY boo.created_at DESC, boo.id DESC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM billing_overpayment_obligations`),
      ]);
      return {
        items: rows.map((r) => ({
          ...r,
          chargeId: r.charge_id,
          receiptId: r.receipt_id,
          referenceId: `CHG-${r.charge_id}`,
          amount: n(r.amount),
          resolutionNote: r.resolution_note,
          createdAt: r.created_at,
        })),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    if (type === 'bank-verifications') {
      const [rows, cnt] = await Promise.all([
        this.prisma.$queryRaw<any[]>(Prisma.sql`
          SELECT 'STORE' AS owner_type, bavt.id::text, bavt.reference_code, bavt.expected_amount::numeric,
                 sbir.amount::numeric AS received_amount, sbro.refund_amount::numeric, sbro.refund_status, bavt.created_at
          FROM bank_account_verification_transactions bavt
          LEFT JOIN store_bank_inbound_receipts sbir ON sbir.verification_tx_id = bavt.id
          LEFT JOIN store_bank_refund_obligations sbro ON sbro.receipt_id = sbir.id
          ORDER BY bavt.created_at DESC LIMIT ${pageSize} OFFSET ${offset}
        `),
        this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM bank_account_verification_transactions`),
      ]);
      return {
        items: rows.map((r) => ({
          ...r,
          referenceId: r.reference_code || `BV-${r.id}`,
          amount: n(r.received_amount ?? r.expected_amount),
          status: r.refund_status || (r.received_amount != null ? 'PAID' : 'PENDING'),
          createdAt: r.created_at,
          expectedAmount: n(r.expected_amount),
          receivedAmount: r.received_amount != null ? n(r.received_amount) : null,
          refundAmount: r.refund_amount != null ? n(r.refund_amount) : null,
        })),
        total: Number(cnt[0]?.count || 0),
        page,
        pageSize,
      };
    }

    // store-cash
    const [rows, cnt] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT scv.id::text AS voucher_id, ('VCH-' || scv.id::text) AS code, scv.collecting_store_id::text AS store_id, scv.rental_id::text,
               scv.amount::numeric, scv.status, scr.created_at AS collected_at, scr.wallet_transaction_id::text,
               wt.amount::numeric AS offset_amount
        FROM store_cash_vouchers scv
        LEFT JOIN store_cash_receipts scr ON scr.voucher_id = scv.id
        LEFT JOIN wallet_transactions wt ON wt.transaction_id = scr.wallet_transaction_id
        ORDER BY scv.created_at DESC, scv.id DESC LIMIT ${pageSize} OFFSET ${offset}
      `),
      this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`SELECT COUNT(*)::int AS count FROM store_cash_vouchers`),
    ]);
    return {
      items: rows.map((r) => ({
        ...r,
        amount: n(r.amount),
        offsetAmount: r.offset_amount != null ? Math.abs(n(r.offset_amount)) : 0,
        matched: Boolean(r.wallet_transaction_id),
      })),
      total: Number(cnt[0]?.count || 0),
      page,
      pageSize,
    };
  }
}
