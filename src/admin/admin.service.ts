import { CreatePayosBatchPayoutDto, EstimatePayoutCreditDto, ListPayosPayoutsQueryDto } from './dto/payos-payout.dto';
import { UpdateAdminStoreDto } from './dto/update-admin-store.dto';
import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Optional, Inject, Logger } from '@nestjs/common';
import { PayOSPayoutService, PayOSPayoutPreDispatchException } from '../payments/payos-payout.service';
import { AdminRepository } from './admin.repository';
import { JwtStrategy } from '../auth/jwt.strategy';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import {
  verifyPayosPayoutEvidence,
  verifyPayosPayoutRejectionEvidence,
  PayosPayoutExpectedCriteria,
} from '../payments/payos-payout-verifier';
import { WalletMapper } from '../store-wallet/mappers/wallet.mapper';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { buildCashflowDateRange, CASHFLOW_TIMEZONE_OFFSET } from '../common/cashflow/cashflow-date.util';
import { CashflowQueryDto } from '../common/cashflow/cashflow-query.dto';
import { EventsGateway } from '../websocket/events.gateway';
import { isBootstrapSuperAdmin, isDeprecatedStoreRole, isPlatformRoleCode, resolveAuthority } from '../auth/authority.policy';
import { buildAnalyticsDateRange } from '../analytics/utils/analytics-date-range.util';
import {
  AdminDashboardQueryDto,
  AdminTimeseriesAnalyticsQueryDto,
  AdminStoresLeaderboardQueryDto,
} from './dto/admin-analytics-query.dto';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    @Inject(AdminRepository)
    private readonly adminRepo: AdminRepository,
    @Optional()
    private readonly payosPayoutService?: PayOSPayoutService,
    @Optional() private readonly cacheService?: DashboardCacheService,
    @Optional() private readonly eventsGateway?: EventsGateway,
  ) { }

  private async invalidateAdminAndStoreCaches(storeId?: string | number | bigint) {
    if (!this.cacheService || typeof this.cacheService.invalidatePrefix !== 'function') return;
    try {
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidateKey('admin:stats'),
        this.cacheService.invalidatePrefix('admin:operations'),
        this.cacheService.invalidatePrefix('admin:revenue:'),
        this.cacheService.invalidatePrefix('admin:growth:'),
        this.cacheService.invalidatePrefix('admin:stores-leaderboard:'),
        this.cacheService.invalidatePrefix('admin:store-subscriptions:'),
        this.cacheService.invalidatePrefix('stores:'),
        this.cacheService.invalidateKey('stores:active_page1_20'),
        this.cacheService.invalidateKey('rentals:available_packages'),
      ];
      if (storeId) {
        promises.push(this.cacheService.invalidatePrefix(`dash:store:${storeId.toString()}:`));
        promises.push(this.cacheService.invalidatePrefix(`staff:dashboard:store:${storeId.toString()}:`));
      }
      await Promise.all(promises);
    } catch (error) {
      this.logger.warn(
        `Dashboard cache invalidation failed: ${error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  private sanitizeStoreRecord(store: any) {
    if (!store || typeof store !== 'object') return store;
    const { logoPublicId: _logoPublicId, ...safeStore } = store;
    return safeStore;
  }

  async listPendingStores(query?: any) {
    const res = await this.adminRepo.findPendingStores(query);
    return {
      ...res,
      items: res.items.map((item: any) => this.sanitizeStoreRecord(item)),
    };
  }

  async listAllStores(query?: any) {
    const res = await this.adminRepo.findAllStores(query);
    return {
      ...res,
      items: res.items.map((item: any) => this.sanitizeStoreRecord(item)),
    };
  }

  async updateStoreById(storeId: string | number | bigint, dto: UpdateAdminStoreDto, _adminUser?: any) {
    const targetStoreId = BigInt(storeId);
    const store = await this.adminRepo.findStoreById(targetStoreId);
    if (!store) {
      throw new NotFoundException('Không tìm thấy cửa hàng');
    }
    const updated = await this.adminRepo.updateStoreById(targetStoreId, dto);
    await this.invalidateAdminAndStoreCaches(targetStoreId);
    const storePayload = this.sanitizeStoreRecord(updated);
    this.emitStoreLifecycleEvent('STORE_UPDATED', storePayload, store.ownerUserId);
    return storePayload;
  }

  private emitStoreLifecycleEvent(event: string, storePayload: any, ownerUserId?: bigint | null) {
    const storeIdStr = storePayload?.storeId?.toString?.() || storePayload?.id?.toString?.();
    if (storeIdStr) {
      this.eventsGateway?.emitToStore?.(storeIdStr, event, storePayload);
    }
    if (ownerUserId) {
      this.eventsGateway?.emitToUser?.(ownerUserId.toString(), event, storePayload);
    }
    this.eventsGateway?.emitToAdmin?.(event, storePayload);
    this.eventsGateway?.emitGlobal?.('STORE_UPDATED', { storeId: storeIdStr, status: storePayload?.status });
  }

  private emitWithdrawalLifecycleEvent(storeId: bigint | null | undefined, payload: any, emitWallet = false) {
    const storeIdStr = storeId ? storeId.toString() : payload?.storeId?.toString?.();
    if (storeIdStr) {
      this.eventsGateway?.emitToStore?.(storeIdStr, 'WITHDRAWAL_UPDATED', payload);
      if (emitWallet) {
        this.eventsGateway?.emitToStore?.(storeIdStr, 'WALLET_UPDATED', {
          storeId: storeIdStr,
          reason: 'WITHDRAWAL_STATUS_CHANGED',
          ...payload,
        });
      }
    }
    this.eventsGateway?.emitToAdmin?.('WITHDRAWAL_UPDATED', payload);
  }

  async approveStore(storeId: string | number | bigint, _adminUser?: any) {
    const targetStoreId = BigInt(storeId);
    const store = await this.adminRepo.findStoreById(targetStoreId);
    if (!store) throw new NotFoundException('Không tìm thấy cửa hàng');
    const res = await this.adminRepo.approveStore(targetStoreId, store.ownerUserId);
    await this.invalidateAdminAndStoreCaches(targetStoreId);
    const sanitized = this.sanitizeStoreRecord(res);
    this.emitStoreLifecycleEvent('STORE_STATUS_CHANGED', sanitized, store.ownerUserId);
    return sanitized;
  }

  async rejectStore(storeId: string | number | bigint, reason: string, _adminUser?: any) {
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cleanReason) throw new BadRequestException('Bắt buộc phải nhập lý do từ chối');
    const targetStoreId = BigInt(storeId);
    const store = await this.adminRepo.findStoreById(targetStoreId);
    if (!store) throw new NotFoundException('Không tìm thấy cửa hàng');
    if (store.status !== 'PENDING') {
      throw new BadRequestException(`Chỉ có thể từ chối cửa hàng đang ở trạng thái PENDING (hiện tại: ${store.status})`);
    }
    const res = await this.adminRepo.rejectStore(targetStoreId);
    await this.invalidateAdminAndStoreCaches(targetStoreId);
    const sanitized = this.sanitizeStoreRecord(res);
    this.emitStoreLifecycleEvent('STORE_STATUS_CHANGED', { ...sanitized, reason: cleanReason }, store.ownerUserId);
    return sanitized;
  }

  async getSystemStats() {
    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet('admin:stats', 15, () => this.adminRepo.getCounts());
    }
    return this.adminRepo.getCounts();
  }

  async getAuditLogs(query?: { page?: number; pageSize?: number }) {
    const { orderLogs, priceLogs, totalOrderLogs, totalPriceLogs, page, pageSize } =
      await this.adminRepo.findAuditLogs(query);
    const total = Math.max(totalOrderLogs, totalPriceLogs);
    return {
      orderLogs: orderLogs.map((l: any) => ({
        id: l.historyId.toString(),
        orderId: l.orderId.toString(),
        orderNumber: l.order?.orderNumber,
        fromStatus: l.fromStatus,
        toStatus: l.toStatus,
        note: l.note,
        changedBy: l.changedByUser?.fullName || 'Hệ thống',
        changedAt: l.changedAt,
      })),
      priceLogs: priceLogs.map((p: any) => ({
        id: p.historyId.toString(),
        productId: p.productId.toString(),
        productName: p.product?.productName,
        oldPrice: p.oldPrice,
        newPrice: p.newPrice,
        reason: p.reason,
        changedAt: p.changedAt,
      })),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
        totalOrderLogs,
        totalPriceLogs,
      },
    };
  }

  async listAuditLogs(query?: { page?: number; pageSize?: number }) {
    return this.getAuditLogs(query);
  }

  async listUsers(query?: any) {
    const res = await this.adminRepo.findUsers(query);
    const items = res.items.map((u: any) => {
      const authority = resolveAuthority(u);
      return {
        ...u,
        id: u.userId.toString(),
        userId: u.userId.toString(),
        role: authority.role,
        storeId: authority.storeId,
        platformRole: authority.platformRole,
        capabilities: authority.capabilities,
      };
    });
    return {
      items,
      total: res.total,
      page: res.page,
      pageSize: res.pageSize,
    };
  }

  async toggleUserStatus(userId: string | number | bigint, status?: string, _adminUser?: any) {
    const targetUserId = BigInt(userId);
    const user = await this.adminRepo.findUserById(targetUserId);
    if (!user) throw new NotFoundException('Không tìm thấy người dùng');

    const allowedStatuses = ['ACTIVE', 'INACTIVE', 'SUSPENDED'];
    const requestedStatus = status ? String(status).trim().toUpperCase() : undefined;
    if (requestedStatus && !allowedStatuses.includes(requestedStatus)) {
      throw new BadRequestException(`Trạng thái tài khoản không hợp lệ: ${status}`);
    }
    const nextStatus = requestedStatus || (user.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE');

    if (nextStatus !== 'ACTIVE') {
      const actorUserId = _adminUser?.userId ? BigInt(_adminUser.userId) : null;
      if (actorUserId && actorUserId === targetUserId) {
        throw new ForbiddenException('Không thể tự vô hiệu hóa tài khoản quản trị đang đăng nhập');
      }

      const prisma = (this.adminRepo as any)?.prisma;
      if (prisma?.platformMembership?.count) {
        const targetIsSuperAdmin = await prisma.platformMembership.count({
          where: {
            userId: targetUserId,
            status: 'ACTIVE',
            role: { roleCode: 'SUPER_ADMIN' },
          },
        });
        if (targetIsSuperAdmin > 0) {
          const remainingActiveSuperAdmins = await prisma.platformMembership.count({
            where: {
              userId: { not: targetUserId },
              status: 'ACTIVE',
              role: { roleCode: 'SUPER_ADMIN' },
              user: { status: 'ACTIVE' },
            },
          });
          if (remainingActiveSuperAdmins === 0) {
            throw new BadRequestException('Không thể vô hiệu hóa SUPER_ADMIN hoạt động cuối cùng của hệ thống');
          }
        }
      }
    }

    const result = await this.adminRepo.updateUserStatus(targetUserId, nextStatus);
    JwtStrategy.invalidateUserCache(targetUserId);
    if (nextStatus !== 'ACTIVE') {
      await this.eventsGateway?.disconnectUserSockets(targetUserId.toString(), 'Tài khoản đã bị vô hiệu hóa');
    } else {
      this.eventsGateway?.emitToUser?.(targetUserId.toString(), 'USER_STATUS_CHANGED', {
        userId: targetUserId.toString(),
        status: nextStatus,
      });
    }
    this.eventsGateway?.emitToAdmin?.('USER_STATUS_CHANGED', {
      userId: targetUserId.toString(),
      status: nextStatus,
    });
    await this.invalidateAdminAndStoreCaches();
    return result;
  }

  async listPlatformMemberships(query?: any) {
    const res = await this.adminRepo.findPlatformMemberships(query);
    return {
      items: res.items.map((m: any) => ({
        membershipId: m.membershipId.toString(),
        userId: m.userId.toString(),
        roleCode: m.role?.roleCode,
        roleName: m.role?.roleName,
        status: m.status,
        grantedAt: m.grantedAt,
        revokedAt: m.revokedAt,
        reason: m.reason,
        user: m.user ? { ...m.user, userId: m.user.userId.toString() } : null,
        grantedBy: m.grantedBy ? { ...m.grantedBy, userId: m.grantedBy.userId.toString() } : null,
        revokedBy: m.revokedBy ? { ...m.revokedBy, userId: m.revokedBy.userId.toString() } : null,
      })),
      total: res.total,
      page: res.page,
      pageSize: res.pageSize,
    };
  }

  async grantPlatformRole(userId: string | number | bigint, roleCode: string, adminUser?: any, reason?: string) {
    const normalized = (roleCode || '').trim().toUpperCase();
    if (!isPlatformRoleCode(normalized)) {
      throw new BadRequestException(
        `Vai trò hệ thống không hợp lệ: '${roleCode}'. Chỉ hỗ trợ: SYSTEM_STAFF, ADMIN, SYSTEM_ADMIN, SUPER_ADMIN`,
      );
    }

    const targetUserId = BigInt(userId);
    if (
      normalized !== 'SUPER_ADMIN' &&
      typeof (this.adminRepo as any).findUserAuthoritySnapshot === 'function'
    ) {
      const targetSnapshot = await this.adminRepo.findUserAuthoritySnapshot(targetUserId);
      if (targetSnapshot && isBootstrapSuperAdmin(targetSnapshot)) {
        throw new ForbiddenException({
          success: false,
          code: 'BOOTSTRAP_SUPER_ADMIN_PROTECTED',
          message: 'Tài khoản bootstrap SUPER_ADMIN được bảo vệ, không thể hạ hoặc thay thế quyền qua API.',
        });
      }
    }

    const actorUserId = adminUser?.userId || adminUser?.id ? BigInt(adminUser.userId || adminUser.id) : null;
    const created = await this.adminRepo.grantPlatformMembershipTx({
      userId: targetUserId,
      roleCode: normalized,
      actorUserId,
      reason,
    });

    await this.eventsGateway?.disconnectUserSockets(
      targetUserId.toString(),
      `Quyền hệ thống đã được cập nhật sang ${normalized}`,
    );
    JwtStrategy.invalidateUserCache(targetUserId);
    await this.invalidateAdminAndStoreCaches();

    const grantedDto = {
      membershipId: created.membershipId.toString(),
      userId: created.userId.toString(),
      roleCode: created.role?.roleCode || normalized,
      status: created.status,
      grantedAt: created.grantedAt,
      reason: created.reason,
    };
    this.eventsGateway?.emitToAdmin?.('USER_ROLE_UPDATED', grantedDto);
    return grantedDto;
  }

  async revokePlatformRole(userId: string | number | bigint, adminUser?: any, reason?: string) {
    const targetUserId = BigInt(userId);
    const loadSnapshot =
      typeof (this.adminRepo as any).findUserAuthoritySnapshot === 'function'
        ? () => this.adminRepo.findUserAuthoritySnapshot(targetUserId)
        : () => this.adminRepo.findUserById(targetUserId);

    const user = await loadSnapshot();
    if (!user) throw new NotFoundException('Không tìm thấy người dùng');

    if (isBootstrapSuperAdmin(user)) {
      throw new ForbiddenException({
        success: false,
        code: 'BOOTSTRAP_SUPER_ADMIN_PROTECTED',
        message: 'Tài khoản bootstrap SUPER_ADMIN được bảo vệ, không thể thu hồi quyền quản trị tối cao qua API.',
      });
    }

    const actorUserId = adminUser?.userId || adminUser?.id ? BigInt(adminUser.userId || adminUser.id) : null;
    const res = await this.adminRepo.revokePlatformMembershipTx({
      userId: targetUserId,
      actorUserId,
      reason,
    });

    await this.eventsGateway?.disconnectUserSockets(targetUserId.toString(), 'Vai trò hệ thống đã bị thu hồi');
    JwtStrategy.invalidateUserCache(targetUserId);
    await this.invalidateAdminAndStoreCaches();

    const refreshedUser = await loadSnapshot();
    const effectiveAuthority = resolveAuthority(refreshedUser || user);

    const revokedPayload = {
      userId: targetUserId.toString(),
      revokedCount: res.revokedCount,
      newEffectiveRole: effectiveAuthority.role,
      storeId: effectiveAuthority.storeId,
      platformRole: effectiveAuthority.platformRole,
      capabilities: effectiveAuthority.capabilities,
    };
    this.eventsGateway?.emitToAdmin?.('USER_ROLE_UPDATED', revokedPayload);
    return revokedPayload;
  }

  async updateUserRole(userId: string | number | bigint, roleCode: string, adminUser?: any, reason?: string) {
    const normalized = (roleCode || '').trim().toUpperCase();
    if (isDeprecatedStoreRole(normalized)) {
      throw new BadRequestException({
        success: false,
        code: 'DEPRECATED_ROLE_NOT_ALLOWED',
        message: `Vai trò '${normalized}' đã ngừng cấp. Chỉ hỗ trợ SYSTEM_STAFF, ADMIN, SYSTEM_ADMIN, SUPER_ADMIN hoặc thu hồi về CUSTOMER.`,
      });
    }

    if (normalized === 'STORE_OWNER') {
      throw new BadRequestException('Vai trò STORE_OWNER gắn với chủ sở hữu cửa hàng khi đăng ký/duyệt store, không gán trực tiếp tại endpoint này.');
    }

    if (normalized === 'CUSTOMER') {
      const revoked = await this.revokePlatformRole(userId, adminUser, reason || 'Hạ quyền về CUSTOMER');
      return {
        success: true,
        message:
          revoked.newEffectiveRole === 'CUSTOMER'
            ? 'Đã thu hồi quyền hệ thống và chuyển vai trò về CUSTOMER'
            : `Đã thu hồi quyền hệ thống; vai trò hiệu lực hiện tại là ${revoked.newEffectiveRole}`,
        data: revoked,
      };
    }

    if (isPlatformRoleCode(normalized)) {
      const granted = await this.grantPlatformRole(userId, normalized, adminUser, reason);
      return {
        success: true,
        message: `Đã cấp vai trò hệ thống ${normalized}`,
        data: granted,
      };
    }

    throw new BadRequestException(`Vai trò '${roleCode}' không được hỗ trợ`);
  }

  async createSubscriptionPlan(body: any, _adminUser?: any) {
    const { planCode, planName, price, durationDays, maxProducts, description } = body;
    if (!planCode || !planName || price === undefined) {
      throw new BadRequestException('Vui lòng điền đầy đủ mã gói, tên gói và giá cước');
    }

    const existing = await this.adminRepo.findSubscriptionPlanByCode(planCode);
    if (existing) {
      throw new BadRequestException('Mã gói cước đã tồn tại');
    }

    const createdPlan = await this.adminRepo.createSubscriptionPlan({
      planCode,
      planName,
      description: description || null,
      price,
      durationDays: durationDays ? Number(durationDays) : 30,
      maxProducts: maxProducts ? Number(maxProducts) : 50,
      isActive: true,
    });
    this.eventsGateway?.emitToAdmin?.('PACKAGE_CATALOG_UPDATED', { type: 'SUBSCRIPTION_PLAN', action: 'CREATE', planCode });
    this.eventsGateway?.emitGlobal?.('PACKAGE_CATALOG_UPDATED', { type: 'SUBSCRIPTION_PLAN', action: 'CREATE', planCode });
    return createdPlan;
  }

  async createPlan(body: any, _adminUser?: any) {
    return this.createSubscriptionPlan(body, _adminUser);
  }

  async listSubscriptionPlans() {
    return this.adminRepo.findAllSubscriptionPlans();
  }

  async listPlans() {
    return this.listSubscriptionPlans();
  }

  async updateSubscriptionPlan(id: string | number | bigint, body: any, _adminUser?: any) {
    const planId = BigInt(id);
    const existing = await this.adminRepo.findSubscriptionPlanById(planId);
    if (!existing) throw new NotFoundException('Không tìm thấy gói cước');
    const updatedPlan = await this.adminRepo.updateSubscriptionPlan(planId, body);
    this.eventsGateway?.emitToAdmin?.('PACKAGE_CATALOG_UPDATED', { type: 'SUBSCRIPTION_PLAN', action: 'UPDATE', planId: planId.toString() });
    this.eventsGateway?.emitGlobal?.('PACKAGE_CATALOG_UPDATED', { type: 'SUBSCRIPTION_PLAN', action: 'UPDATE', planId: planId.toString() });
    return updatedPlan;
  }

  async updatePlan(id: string | number | bigint, body: any, _adminUser?: any) {
    return this.updateSubscriptionPlan(id, body, _adminUser);
  }

  async createRentalPackage(body: any, _adminUser?: any) {
    const {
      packageCode,
      packageName,
      monthlyPrice,
      depositAmount,
      depositFee,
      description,
      buttonQuantity,
      features,
      minRentalMonths,
    } = body;
    if (!packageCode || !packageName) {
      throw new BadRequestException('Vui lòng điền đầy đủ mã gói và tên gói');
    }

    const existing = await this.adminRepo.findRentalPackageByCode(packageCode);
    if (existing) {
      throw new BadRequestException('Mã gói thuê thiết bị đã tồn tại');
    }

    const qty = buttonQuantity ?? 1;
    const defaultDepositFee = qty * 200000;

    const created = await this.adminRepo.createRentalPackage({
      packageCode,
      packageName,
      description,
      buttonQuantity: qty,
      monthlyPrice: monthlyPrice !== undefined ? Number(monthlyPrice) : 0,
      depositFee: depositFee !== undefined ? depositFee : (depositAmount !== undefined ? depositAmount : defaultDepositFee),
      minRentalMonths: minRentalMonths || 1,
      features: features || [],
      status: 'ACTIVE',
    });
    await this.invalidateAdminAndStoreCaches();
    this.eventsGateway?.emitToAdmin?.('PACKAGE_CATALOG_UPDATED', { type: 'RENTAL_PACKAGE', action: 'CREATE', packageCode });
    this.eventsGateway?.emitGlobal?.('PACKAGE_CATALOG_UPDATED', { type: 'RENTAL_PACKAGE', action: 'CREATE', packageCode });
    return created;
  }

  async listRentalPackages() {
    return this.adminRepo.findAllRentalPackages();
  }

  async updateRentalPackage(id: string | number | bigint, body: any, _adminUser?: any) {
    const packageId = BigInt(id);
    const existing = await this.adminRepo.findRentalPackageById(packageId);
    if (!existing) throw new NotFoundException('Không tìm thấy gói thuê');
    const updated = await this.adminRepo.updateRentalPackage(packageId, body);
    await this.invalidateAdminAndStoreCaches();
    this.eventsGateway?.emitToAdmin?.('PACKAGE_CATALOG_UPDATED', { type: 'RENTAL_PACKAGE', action: 'UPDATE', packageId: packageId.toString() });
    this.eventsGateway?.emitGlobal?.('PACKAGE_CATALOG_UPDATED', { type: 'RENTAL_PACKAGE', action: 'UPDATE', packageId: packageId.toString() });
    return updated;
  }

  async listAllWithdrawals(query?: any) {
    const res = await this.adminRepo.findWithdrawals(query);
    return {
      items: WalletMapper.toWithdrawalDtoList(res.items),
      total: res.total,
      page: res.page,
      pageSize: res.pageSize,
    };
  }

  async listWithdrawals() {
    return this.listAllWithdrawals();
  }

  async getWithdrawalById(withdrawalId: string | number | bigint) {
    const rawWithdrawalId = BigInt(withdrawalId);
    const withdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
    if (!withdrawal) {
      throw new NotFoundException('Yêu cầu rút tiền không tồn tại');
    }
    return withdrawal;
  }

  async confirmWithdrawalTransfer(_withdrawalId: string | number | bigint, _transferEvidenceUrl?: string, _adminUser?: any) {
    throw new BadRequestException({
      success: false,
      errorCode: 'MANUAL_TRANSFER_DEPRECATED',
      message:
        'Phương thức chuyển khoản thủ công đã bị vô hiệu hóa. Trạng thái rút tiền chỉ được xử lý qua PayOS Payout (POST /api/v1/admin/withdrawals/:id/payout).',
    });
  }

  async approveWithdrawalTransfer(withdrawalId: string | number | bigint, adminUser?: any) {
    return this.confirmWithdrawalTransfer(withdrawalId, undefined, adminUser);
  }

  async rejectWithdrawal(withdrawalId: string | number | bigint, reason: string, adminUser?: any) {
    const rawWithdrawalId = BigInt(withdrawalId);
    if (!reason?.trim()) {
      throw new BadRequestException('Vui lòng nhập lý do từ chối yêu cầu rút tiền');
    }

    const withdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
    if (!withdrawal) throw new NotFoundException('Yêu cầu rút tiền không tồn tại');
    if (withdrawal.status !== 'PENDING') {
      throw new BadRequestException('Yêu cầu đang ở trạng thái ' + withdrawal.status + ', không thể từ chối');
    }

    const res = await this.adminRepo.rejectWithdrawalTransaction(
      withdrawal,
      reason,
      adminUser?.userId ? BigInt(adminUser.userId) : undefined,
    );
    await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
    this.emitWithdrawalLifecycleEvent(
      withdrawal.storeId,
      { withdrawalId: rawWithdrawalId.toString(), status: 'REJECTED', reason },
      true,
    );
    return res;
  }

  async getPayosPayoutBalance() {
    if (!this.payosPayoutService) {
      throw new BadRequestException({
        success: false,
        code: 'PAYOS_PAYOUT_NOT_CONFIGURED',
        message: 'Kênh chi hộ PayOS Payout chưa được tích hợp hoặc cấu hình',
      });
    }
    return this.payosPayoutService.getPayoutBalance();
  }

  async getPayOSPayoutBalance() {
    return this.getPayosPayoutBalance();
  }

  async executePayOSPayout(withdrawalId: string | number | bigint, adminUser?: any) {
    const rawWithdrawalId = BigInt(withdrawalId);

    // Pre-claim validation: fail fast without stranding the withdrawal in PROCESSING
    const precheck = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
    if (!precheck) throw new NotFoundException('Yêu cầu rút tiền không tồn tại');
    if (precheck.status !== 'PENDING') {
      throw new BadRequestException(
        `Yêu cầu rút tiền đang ở trạng thái ${precheck.status}, không thể xuất lệnh chi hộ hoặc đang được xử lý đồng thời`,
      );
    }

    if (!this.payosPayoutService && process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER !== 'true') {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }

    if (!precheck.bankAccountEncrypted || !precheck.bankAccountHash || !precheck.bankBinSnapshot) {
      throw new BadRequestException('Thiếu snapshot tài khoản ngân hàng đã mã hóa hoặc mã BIN (Fail-Closed)');
    }

    let toAccountNumber = '';
    try {
      toAccountNumber = CryptoVaultUtil.decryptAccountNumber(precheck.bankAccountEncrypted).trim();
    } catch (err: any) {
      this.logger.error(`Lỗi giải mã tài khoản cho withdrawal #${rawWithdrawalId}: ${err?.message}`);
      throw new BadRequestException('Lỗi giải mã tài khoản nhận tiền (Fail-Closed)');
    }

    if (!toAccountNumber) {
      throw new BadRequestException('Số tài khoản nhận tiền sau giải mã rỗng (Fail-Closed)');
    }

    // Xác minh hash trước khi gửi tiền
    const computedHash = CryptoVaultUtil.hashAccountNumber(toAccountNumber);
    if (computedHash !== precheck.bankAccountHash) {
      throw new BadRequestException('Tính toàn vẹn của tài khoản nhận tiền bị vi phạm (Hash Mismatch)');
    }

    // Số tiền PayOS thực chuyển bắt buộc là netAmount (amount - fee)
    const payoutAmount = precheck.netAmount ? Number(precheck.netAmount) : Number(precheck.amount) - Number(precheck.fee || 0);
    if (!Number.isInteger(payoutAmount) || payoutAmount <= 0) {
      throw new BadRequestException('Số tiền chi hộ thực chuyển (netAmount) không hợp lệ');
    }

    // Ý 3: If running on dynamic-IP instance (Render Node-1/Node-2), atomically claim & enqueue OutboxEvent
    // so only static-IP Node-3 dispatches PayOS Payout (safe even if Node-3 is temporarily offline).
    if (process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER === 'true') {
      const prisma = (this.adminRepo as any)?.prisma;
      if (!prisma?.$transaction) {
        throw new BadRequestException('Không thể đưa yêu cầu chi hộ vào hàng đợi static-IP worker');
      }
      const adminUserIdStr = adminUser?.userId ? String(adminUser.userId) : null;
      const outboxEvent = await prisma.$transaction(async (tx: any) => {
        const count = await tx.$executeRaw`
          UPDATE store_withdrawals
          SET status = 'PROCESSING', updated_at = NOW()
          WHERE withdrawal_id = ${rawWithdrawalId} AND status = 'PENDING'
        `;
        if (count === 0) {
          throw new BadRequestException('Yêu cầu rút tiền đang được xử lý đồng thời hoặc đã thay đổi trạng thái');
        }
        return tx.outboxEvent.create({
          data: {
            eventType: 'STORE_WITHDRAWAL_PAYOUT',
            payload: {
              withdrawalId: rawWithdrawalId.toString(),
              adminUserId: adminUserIdStr,
            },
            status: 'PENDING',
          },
        });
      });

      const waitBudgetMs = Math.max(
        1000,
        Number(process.env.PAYOS_PAYOUT_DELEGATE_WAIT_MS) || 12000,
      );
      const deadline = Date.now() + waitBudgetMs;
      while (Date.now() < deadline) {
        const latestOutbox = await prisma.outboxEvent.findUnique({
          where: { id: outboxEvent.id },
        });
        const latestWithdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);

        if (latestOutbox?.status === 'COMPLETED' && latestWithdrawal) {
          await this.invalidateAdminAndStoreCaches(precheck.storeId);
          return latestWithdrawal;
        }
        if (latestWithdrawal?.status === 'PENDING_RECONCILIATION') {
          await this.invalidateAdminAndStoreCaches(precheck.storeId);
          throw new BadRequestException(
            `Xuất lệnh chi hộ PayOS chưa rõ kết quả: ${latestWithdrawal.failureReason || 'Lỗi cổng PayOS'}. Yêu cầu được giữ ở trạng thái PENDING_RECONCILIATION để đối soát, số dư ví không tự ý hoàn lại để chống chi kép.`,
          );
        }
        if (latestOutbox?.status === 'FAILED') {
          await this.invalidateAdminAndStoreCaches(precheck.storeId);
          throw new BadRequestException(
            `Xuất lệnh chi hộ PayOS chưa rõ kết quả: ${latestOutbox.error || 'Lỗi cổng PayOS'}.`,
          );
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      const currentWithdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
      await this.invalidateAdminAndStoreCaches(precheck.storeId);
      return currentWithdrawal || precheck;
    }

    // Atomic race-condition prevention via Pure Repository
    const claimed = await this.adminRepo.claimPendingWithdrawal(rawWithdrawalId);
    if (!claimed) {
      const current = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
      if (!current) throw new NotFoundException('Yêu cầu rút tiền không tồn tại');
      throw new BadRequestException(
        `Yêu cầu rút tiền đang ở trạng thái ${current.status}, không thể xuất lệnh chi hộ hoặc đang được xử lý đồng thời`
      );
    }

    return this.dispatchClaimedWithdrawalPayout(
      rawWithdrawalId,
      adminUser?.userId ? BigInt(adminUser.userId) : null,
    );
  }

  async dispatchClaimedWithdrawalPayout(
    rawWithdrawalId: bigint,
    adminUserId: bigint | null = null,
    options?: { isRetry?: boolean },
  ) {
    const withdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
    if (!withdrawal) throw new NotFoundException('Yêu cầu rút tiền không tồn tại');
    if (withdrawal.providerPayoutId || !['PROCESSING', 'PENDING'].includes(withdrawal.status)) {
      return withdrawal;
    }
    if (!this.payosPayoutService) {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }

    const providerReferenceId = withdrawal.providerReferenceId || withdrawal.withdrawalCode;
    if (!withdrawal.bankAccountEncrypted || !withdrawal.bankAccountHash || !withdrawal.bankBinSnapshot) {
      throw new BadRequestException('Thiếu snapshot tài khoản ngân hàng đã mã hóa hoặc mã BIN (Fail-Closed)');
    }

    const toAccountNumber = CryptoVaultUtil.decryptAccountNumber(withdrawal.bankAccountEncrypted).trim();
    if (!toAccountNumber) {
      throw new BadRequestException('Số tài khoản nhận tiền sau giải mã rỗng (Fail-Closed)');
    }
    const computedHash = CryptoVaultUtil.hashAccountNumber(toAccountNumber);
    if (computedHash !== withdrawal.bankAccountHash) {
      throw new BadRequestException('Tính toàn vẹn của tài khoản nhận tiền bị vi phạm (Hash Mismatch)');
    }

    const payoutAmount = withdrawal.netAmount
      ? Number(withdrawal.netAmount)
      : Number(withdrawal.amount) - Number(withdrawal.fee || 0);
    if (!Number.isInteger(payoutAmount) || payoutAmount <= 0) {
      throw new BadRequestException('Số tiền chi hộ thực chuyển (netAmount) không hợp lệ');
    }

    const payoutPayload = {
      referenceId: providerReferenceId,
      amount: payoutAmount,
      description: ('Chi ho SOB ' + withdrawal.withdrawalCode).slice(0, 25),
      toBin: withdrawal.bankBinSnapshot.trim(),
      toAccountNumber,
    };

    try {
      let existingPayoutId: string | null = null;
      if (options?.isRetry && typeof this.payosPayoutService.getPayouts === 'function') {
        const listRes = await this.payosPayoutService.getPayouts({ referenceId: providerReferenceId });
        const rawList = Array.isArray(listRes?.data?.payouts)
          ? listRes.data.payouts
          : Array.isArray(listRes?.data)
            ? listRes.data
            : [];
        const matched = rawList.filter((p: any) => p?.referenceId === providerReferenceId);
        if (matched.length === 1 && matched[0]?.id) {
          existingPayoutId = String(matched[0].id).trim();
        }
      }

      let providerPayoutId: string | null = existingPayoutId;
      if (!providerPayoutId) {
        const payoutResult = await this.payosPayoutService.createPayout(payoutPayload);
        providerPayoutId = payoutResult?.data?.id ? String(payoutResult.data.id).trim() : null;
      }

      await this.adminRepo.supplementPayoutIdIfAllowed(
        rawWithdrawalId,
        providerReferenceId,
        providerPayoutId,
        adminUserId,
      );
      const updated = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
      await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
      this.emitWithdrawalLifecycleEvent(withdrawal.storeId, {
        withdrawalId: rawWithdrawalId.toString(),
        status: updated?.status || 'PROCESSING',
        providerPayoutId: updated?.providerPayoutId || null,
      });
      return updated;
    } catch (err: any) {
      if (err instanceof PayOSPayoutPreDispatchException && !options?.isRetry) {
        const prisma = (this.adminRepo as any)?.prisma;
        if (prisma?.$executeRaw) {
          await prisma.$executeRaw`
            UPDATE store_withdrawals
            SET status = 'PENDING',
                failure_reason = ${String(err.message || 'Pre-dispatch PayOS error').slice(0, 500)},
                updated_at = NOW()
            WHERE withdrawal_id = ${rawWithdrawalId}
              AND status = 'PROCESSING'
              AND provider_payout_id IS NULL
          `.catch(() => { });
        }
        await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
        this.emitWithdrawalLifecycleEvent(withdrawal.storeId, {
          withdrawalId: rawWithdrawalId.toString(),
          status: 'PENDING',
          failureReason: err.message,
        });
        throw new BadRequestException(
          `Chưa thể gửi lệnh chi hộ PayOS (lỗi trước khi phát lệnh): ${err.message || 'Lỗi cấu hình/hạn mức PayOS'}. Yêu cầu được giữ ở trạng thái PENDING để thử lại.`,
        );
      }
      // Invariant PAY-01: Never auto-refund wallet on timeout or uncertain provider error!
      await this.adminRepo.markWithdrawalPendingReconciliation(
        rawWithdrawalId,
        err.message || 'Lỗi kết nối hoặc xử lý từ PayOS',
      );
      await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
      this.emitWithdrawalLifecycleEvent(withdrawal.storeId, {
        withdrawalId: rawWithdrawalId.toString(),
        status: 'PENDING_RECONCILIATION',
        failureReason: err.message,
      });
      throw new BadRequestException(
        `Xuất lệnh chi hộ PayOS chưa rõ kết quả: ${err.message || 'Lỗi cổng PayOS'}. Yêu cầu được giữ ở trạng thái PENDING_RECONCILIATION để đối soát, số dư ví không tự ý hoàn lại để chống chi kép.`,
      );
    }
  }

  async payoutViaPayOS(withdrawalId: string | number | bigint, adminUser?: any) {
    return this.executePayOSPayout(withdrawalId, adminUser);
  }

  async syncPayoutStatus(withdrawalId: string | number | bigint, _adminUser?: any) {
    const rawWithdrawalId = BigInt(withdrawalId);
    const withdrawal = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
    if (!withdrawal) throw new NotFoundException('Yêu cầu rút tiền không tồn tại');

    if (!this.payosPayoutService) {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }

    const formatResponse = (
      withdrawalRecord: any,
      outcome: 'PENDING' | 'SUCCESS' | 'FAILED',
      reasonCode: string,
      payoutId: string | null,
      message: string,
    ) => ({
      withdrawal: WalletMapper.toWithdrawalDto(withdrawalRecord),
      reconciliation: {
        outcome,
        reasonCode,
        payoutId: payoutId || null,
      },
      message,
    });

    let statusData: any = null;
    let targetPayout: any = null;
    let expectedPayoutId: string | null = withdrawal.providerPayoutId ? String(withdrawal.providerPayoutId).trim() : null;

    if (withdrawal.providerPayoutId) {
      try {
        statusData = await this.payosPayoutService.getPayout(withdrawal.providerPayoutId);
        targetPayout = statusData?.data;
      } catch (err: any) {
        return formatResponse(
          withdrawal,
          'PENDING',
          'PROVIDER_LOOKUP_ERROR',
          expectedPayoutId,
          'Lỗi khi lấy chi tiết payout từ provider. Giữ trạng thái chờ đối soát.',
        );
      }
    } else if (withdrawal.providerReferenceId) {
      try {
        statusData = await this.payosPayoutService.getPayouts({ referenceId: withdrawal.providerReferenceId });
      } catch (err: any) {
        return formatResponse(
          withdrawal,
          'PENDING',
          'PROVIDER_LIST_ERROR',
          null,
          'Lỗi khi tra cứu danh sách payouts từ provider. Giữ trạng thái chờ đối soát.',
        );
      }

      const rawList = statusData?.data?.payouts || statusData?.data || [];
      const payoutsList = Array.isArray(rawList) ? rawList : [];

      const matched = payoutsList.filter(
        (p: any) =>
          p.referenceId === withdrawal.providerReferenceId ||
          p.referenceId === withdrawal.withdrawalCode ||
          p.id === withdrawal.providerReferenceId,
      );

      if (matched.length === 1) {
        const found = matched[0];
        if (!found.id) {
          return formatResponse(
            withdrawal,
            'PENDING',
            'PAYOUT_ID_MISSING',
            null,
            'Bản ghi payout không có ID chi tiết từ provider, không thể xác thực an toàn. Giữ trạng thái chờ đối soát.',
          );
        }
        expectedPayoutId = String(found.id).trim();
        await this.adminRepo.supplementPayoutIdIfAllowed
          ?.(
            rawWithdrawalId,
            withdrawal.providerReferenceId,
            expectedPayoutId,
            null,
          )
          ?.catch?.(() => { });

        const hasInlineTransactions =
          Array.isArray(found?.transactions) &&
          found.transactions.length > 0 &&
          found.transactions.some(
            (t: any) =>
              t?.id &&
              (t?.referenceId || t?.reference) &&
              typeof t?.amount === 'number' &&
              (t?.toBin || t?.bin || t?.recipientBin) &&
              (t?.toAccountNumber || t?.accountNumberHash || t?.recipientAccountNumberHash) &&
              (t?.state || t?.status),
          );

        if (hasInlineTransactions) {
          targetPayout = found;
        } else {
          try {
            const detailRes = await this.payosPayoutService.getPayout(found.id);
            targetPayout = detailRes?.data;
            if (!targetPayout) {
              return formatResponse(
                withdrawal,
                'PENDING',
                'PAYOUT_DETAIL_EMPTY',
                expectedPayoutId,
                'Phản hồi chi tiết payout từ provider rỗng, không dùng bản tóm tắt thay thế. Giữ trạng thái chờ đối soát.',
              );
            }
          } catch (err: any) {
            return formatResponse(
              withdrawal,
              'PENDING',
              'PAYOUT_DETAIL_ERROR',
              expectedPayoutId,
              'Lỗi khi lấy chi tiết payout từ provider. Không dùng bản tóm tắt thay thế, giữ trạng thái chờ đối soát.',
            );
          }
        }
      } else {
        const isNone = matched.length === 0;
        return formatResponse(
          withdrawal,
          'PENDING',
          isNone ? 'NO_MATCHED_PAYOUT' : 'MULTIPLE_MATCHED_PAYOUTS',
          null,
          isNone
            ? 'Không tìm thấy giao dịch payout phù hợp với referenceId trên PayOS, giữ trạng thái chờ đối soát'
            : 'Có nhiều hơn một payout trùng referenceId trên PayOS, giữ trạng thái chờ đối soát thủ công',
        );
      }
    } else {
      return formatResponse(
        withdrawal,
        'PENDING',
        'NO_PAYOUT_REFERENCE',
        null,
        'Chưa có thông tin provider reference id hoặc payout id',
      );
    }

    if (!targetPayout) {
      return formatResponse(
        withdrawal,
        'PENDING',
        'PAYOUT_DETAIL_EMPTY',
        expectedPayoutId,
        'Không thể trích xuất dữ liệu chi tiết payout từ provider. Giữ trạng thái chờ đối soát.',
      );
    }

    const verifiedPayoutId = String(targetPayout.id || '').trim();
    if (!verifiedPayoutId) {
      return formatResponse(
        withdrawal,
        'PENDING',
        'PAYOUT_ID_MISSING',
        null,
        'Thiếu thông tin payout ID từ cổng thanh toán. Giữ trạng thái chờ đối soát.',
      );
    }

    const netAmount = withdrawal.netAmount !== null && withdrawal.netAmount !== undefined
      ? Math.round(Number(withdrawal.netAmount))
      : Math.round(Number(withdrawal.amount) - Number(withdrawal.fee || 0));

    const expectedHash = withdrawal.bankAccountHash ? String(withdrawal.bankAccountHash).trim() : null;
    const expectedEncrypted = withdrawal.bankAccountEncrypted ? String(withdrawal.bankAccountEncrypted).trim() : null;

    if (!expectedHash && !expectedEncrypted) {
      return formatResponse(
        withdrawal,
        'PENDING',
        'MISSING_SNAPSHOT',
        verifiedPayoutId,
        'Yêu cầu rút tiền thiếu snapshot tài khoản ngân hàng (cả hash và bản mã hóa đều trống). Dừng đối soát để bảo vệ an toàn.',
      );
    }

    let decryptedAccount = '';
    if (expectedEncrypted) {
      try {
        decryptedAccount = CryptoVaultUtil.decryptAccountNumber(expectedEncrypted).replace(/\s+/g, '').toUpperCase();
      } catch (err: any) {
        return formatResponse(
          withdrawal,
          'PENDING',
          'INCONSISTENT_SNAPSHOT',
          verifiedPayoutId,
          'Không thể giải mã snapshot tài khoản ngân hàng trong yêu cầu rút tiền. Dừng đối soát để bảo vệ an toàn.',
        );
      }
    }

    if (expectedHash && decryptedAccount) {
      let decryptedSha256 = '';
      let decryptedHmac = '';
      try {
        decryptedSha256 = CryptoVaultUtil.computeDeterministicAccountHash(decryptedAccount);
      } catch { }
      try {
        decryptedHmac = CryptoVaultUtil.hashAccountNumber(decryptedAccount);
      } catch { }

      const isConsistent = expectedHash === decryptedSha256 || (decryptedHmac && expectedHash === decryptedHmac);
      if (!isConsistent) {
        return formatResponse(
          withdrawal,
          'PENDING',
          'INCONSISTENT_SNAPSHOT',
          verifiedPayoutId,
          'Snapshot tài khoản ngân hàng không nhất quán giữa hash và dữ liệu mã hóa. Dừng đối soát để bảo vệ an toàn.',
        );
      }
    }

    const criteria: PayosPayoutExpectedCriteria = {
      amount: netAmount,
      payoutReference: withdrawal.providerReferenceId || withdrawal.withdrawalCode,
      targetBankBin: withdrawal.bankBinSnapshot || withdrawal.bankCode,
      targetAccountHash: expectedHash || (decryptedAccount ? CryptoVaultUtil.hashAccountNumber(decryptedAccount) : undefined),
      expectedPayoutId: expectedPayoutId || undefined,
    };

    const successVerif = verifyPayosPayoutEvidence(targetPayout, criteria);
    if (successVerif.isVerified) {
      await this.adminRepo.finalizeSucceededWithdrawalTransaction(
        rawWithdrawalId,
        successVerif.providerPayoutId,
      );
      await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
      const fresh = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
      this.emitWithdrawalLifecycleEvent(
        withdrawal.storeId,
        {
          withdrawalId: rawWithdrawalId.toString(),
          status: 'SUCCEEDED',
          providerPayoutId: successVerif.providerPayoutId,
        },
        true,
      );
      return formatResponse(
        fresh || withdrawal,
        'SUCCESS',
        'PAYOUT_VERIFIED_SUCCESS',
        successVerif.providerPayoutId,
        'Xác thực payout thành công, đã khấu trừ số dư đóng băng và hoàn tất giao dịch rút tiền.',
      );
    }

    const rejectionVerif = verifyPayosPayoutRejectionEvidence(targetPayout, criteria);
    if (rejectionVerif.isVerified) {
      await this.adminRepo.refundFailedWithdrawalTransaction(
        rawWithdrawalId,
        `PayOS xác nhận chi hộ thất bại: ${rejectionVerif.reason || 'REJECTED'}`,
      );
      await this.invalidateAdminAndStoreCaches(withdrawal.storeId);
      const fresh = await this.adminRepo.findWithdrawalById(rawWithdrawalId);
      this.emitWithdrawalLifecycleEvent(
        withdrawal.storeId,
        {
          withdrawalId: rawWithdrawalId.toString(),
          status: 'FAILED',
          reason: rejectionVerif.reason || 'REJECTED',
        },
        true,
      );
      return formatResponse(
        fresh || withdrawal,
        'FAILED',
        'PAYOUT_TERMINAL_FAILURE',
        rejectionVerif.providerPayoutId,
        'PayOS xác nhận chi hộ thất bại, đã hoàn tiền về ví cửa hàng thành công.',
      );
    }

    return formatResponse(
      withdrawal,
      'PENDING',
      'PENDING_TERMINAL_CONFIRMATION',
      verifiedPayoutId,
      successVerif.reason || rejectionVerif.reason || 'Giao dịch payout đang ở trạng thái trung gian, tiếp tục chờ đối soát.',
    );
  }

  async createBatchPayout(params: CreatePayosBatchPayoutDto) {
    if (process.env.NODE_ENV === 'production' && process.env.PAYOS_RAW_BATCH_PAYOUT_ENABLED !== 'true') {
      throw new BadRequestException({
        success: false,
        errorCode: 'RAW_BATCH_PAYOUT_DEPRECATED',
        message: 'API chi hộ hàng loạt trực tiếp đã bị tắt trên môi trường Production. Vui lòng dùng luồng duyệt withdrawal chuẩn.',
      });
    }
    const ledgerPrefixes = ['WDR-', 'PAYREF_', 'REF-', 'REF_OBL_', 'SBV-', 'DEP-'];
    const refs = [params?.referenceId, ...(params?.payouts || []).map((p) => p?.referenceId)].filter(Boolean);
    if (refs.some((r) => ledgerPrefixes.some((pfx) => String(r).toUpperCase().startsWith(pfx)))) {
      throw new BadRequestException('Không được phép dùng raw batch payout cho mã giao dịch thuộc sổ cái tự động');
    }
    if (!this.payosPayoutService) {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }
    return this.payosPayoutService.createBatchPayout(params);
  }

  async estimatePayoutCredit(params: EstimatePayoutCreditDto) {
    if (!this.payosPayoutService) {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }
    return this.payosPayoutService.estimateCredit(params);
  }

  async listPayosPayouts(query?: ListPayosPayoutsQueryDto) {
    if (!this.payosPayoutService) {
      throw new BadRequestException('PayOSPayoutService chưa sẵn sàng');
    }
    return this.payosPayoutService.getPayouts(query);
  }

  async getDashboard(query: AdminDashboardQueryDto) {
    const cacheKey = `admin:dashboard:${query.fromDate || 'all'}:${query.toDate || 'all'}:${query.compareWith || 'none'}`;
    const fetcher = async () => {
      const dateRange = (query.fromDate || query.toDate)
        ? buildAnalyticsDateRange(query.fromDate, query.toDate, 'day')
        : {};
      return this.adminRepo.getAdminDashboardData(dateRange, query.compareWith);
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getRevenueAnalytics(query: AdminTimeseriesAnalyticsQueryDto) {
    const groupBy = query.groupBy || 'day';
    const cacheKey = `admin:revenue:${query.fromDate || 'all'}:${query.toDate || 'all'}:${groupBy}`;
    const fetcher = async () => {
      const dateRange = (query.fromDate || query.toDate)
        ? buildAnalyticsDateRange(query.fromDate, query.toDate, groupBy)
        : {};
      return this.adminRepo.getAdminRevenueAnalytics(dateRange, groupBy);
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getGrowthAnalytics(query: AdminTimeseriesAnalyticsQueryDto) {
    const groupBy = query.groupBy || 'day';
    const cacheKey = `admin:growth:${query.fromDate || 'all'}:${query.toDate || 'all'}:${groupBy}`;
    const fetcher = async () => {
      const dateRange = (query.fromDate || query.toDate)
        ? buildAnalyticsDateRange(query.fromDate, query.toDate, groupBy)
        : {};
      return this.adminRepo.getAdminGrowthAnalytics(dateRange, groupBy);
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getOperationsAnalytics() {
    const cacheKey = 'admin:operations';
    const fetcher = async () => this.adminRepo.getAdminOperationsAnalytics();

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getStoresLeaderboard(query: AdminStoresLeaderboardQueryDto) {
    const page = Math.max(query.page || 1, 1);
    const pageSize = Math.min(query.pageSize || 20, 100);
    const sortBy = query.sortBy || 'gmv';
    const sortOrder = query.sortOrder || 'desc';

    const cacheKey = `admin:stores-leaderboard:${page}:${pageSize}:${sortBy}:${sortOrder}`;
    const fetcher = async () => this.adminRepo.getAdminStoresLeaderboard({ page, pageSize, sortBy, sortOrder });

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, fetcher);
    }
    return fetcher();
  }

  async getAdminCashflow(query?: CashflowQueryDto) {
    const groupBy = query?.groupBy || 'month';
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, groupBy);
    const bypassCache = query?.refresh === 'true' || query?.refresh === '1';
    const cacheKey = `admin:cashflow:${query?.fromDate || 'none'}:${query?.toDate || 'none'}:${groupBy}`;

    const load = async () => {
      const data = await this.adminRepo.getAdminCashflowData(dateRange, groupBy);
      return {
        filter: {
          fromDate: query?.fromDate || null,
          toDate: query?.toDate || null,
          groupBy,
        },
        timezone: CASHFLOW_TIMEZONE_OFFSET,
        periodBoundary: {
          from: dateRange.fromDate ? dateRange.fromDate.toISOString() : null,
          toExclusive: dateRange.toDateExclusive ? dateRange.toDateExclusive.toISOString() : null,
        },
        asOf: new Date().toISOString(),
        ...data,
      };
    };

    if (!bypassCache && this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, 30, load);
    }
    return load();
  }

  async getAdminReconciliation(type: string, query?: CashflowQueryDto) {
    const allowed = ['orders', 'wallets', 'deposits', 'payouts', 'overpayments', 'bank-verifications', 'store-cash'];
    const normalized = (type || '').trim().toLowerCase();
    if (!allowed.includes(normalized)) {
      throw new BadRequestException(`type đối soát phải thuộc: ${allowed.join(', ')}`);
    }
    return this.adminRepo.getAdminReconciliation(normalized, {
      page: query?.page,
      pageSize: query?.pageSize,
      status: query?.status,
    });
  }
}
