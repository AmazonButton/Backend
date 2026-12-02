import { normalizeBankBin, bankEvidenceKey, bankBinsMatch } from '../common/utils/bank-identifier.util';
import { Injectable, Inject, BadRequestException, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import {
  buildCashflowPeriodSql,
  CashflowDateRange,
  CashflowGroupBy,
} from '../common/cashflow/cashflow-date.util';

@Injectable()
export class CustomersRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) { }

  private toNumber(val: unknown): number {
    return Number(val || 0);
  }

  async getCustomerProfileByUserId(userId: bigint) {
    return this.prisma.customerProfile.findUnique({
      where: { userId },
    });
  }

  async getCustomerDashboard(userId: bigint) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;

    const [ordersSummaryRows, recentOrdersRows, connectedStoresRows, devicesRows, rentalsRows, unreadNotifCount] =
      await Promise.all([
        customerId
          ? this.prisma.$queryRaw<Array<{
            total: number;
            pending: number;
            delivering: number;
            completed: number;
            cancelled: number;
            total_spent: any;
          }>>(Prisma.sql`
              SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE order_status IN ('PENDING', 'CONFIRMED'))::int AS pending,
                COUNT(*) FILTER (WHERE order_status IN ('PREPARING', 'READY_FOR_DELIVERY', 'SHIPPING'))::int AS delivering,
                COUNT(*) FILTER (WHERE order_status IN ('DELIVERED', 'COMPLETED'))::int AS completed,
                COUNT(*) FILTER (WHERE order_status IN ('CANCELLED', 'REJECTED', 'DELIVERY_FAILED'))::int AS cancelled,
                COALESCE(SUM(total_amount) FILTER (WHERE order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS total_spent
              FROM orders
              WHERE customer_id = ${customerId}
            `)
          : [{ total: 0, pending: 0, delivering: 0, completed: 0, cancelled: 0, total_spent: 0 }],

        customerId
          ? this.prisma.$queryRaw<Array<{
            order_id: bigint;
            order_code: string;
            order_status: string;
            total_amount: any;
            order_date: Date;
            store_name: string;
            store_id: bigint;
            items_count: number;
          }>>(Prisma.sql`
              SELECT
                o.order_id,
                o.order_code,
                o.order_status,
                o.total_amount,
                o.order_date,
                s.name AS store_name,
                s.store_id,
                (SELECT COUNT(*)::int FROM order_item oi WHERE oi.order_id = o.order_id) AS items_count
              FROM orders o
              JOIN store s ON s.store_id = o.store_id
              WHERE o.customer_id = ${customerId}
              ORDER BY o.order_date DESC
              LIMIT 5
            `)
          : [],

        customerId
          ? this.prisma.$queryRaw<Array<{
            store_id: bigint;
            name: string;
            code: string;
            logo_url: string | null;
          }>>(Prisma.sql`
              SELECT DISTINCT
                s.store_id,
                s.name,
                s.code,
                s.logo_url
              FROM orders o
              JOIN store s ON s.store_id = o.store_id
              WHERE o.customer_id = ${customerId}
              LIMIT 10
            `)
          : [],

        customerId
          ? this.prisma.$queryRaw<Array<{
            total: number;
            active: number;
            low_battery: number;
          }>>(Prisma.sql`
              SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
                COUNT(*) FILTER (WHERE battery_level < 20)::int AS low_battery
              FROM iot_button
              WHERE customer_id = ${customerId}
            `)
          : [{ total: 0, active: 0, low_battery: 0 }],

        customerId
          ? this.prisma.$queryRaw<Array<{
            total: number;
            active: number;
            expiring_soon: number;
          }>>(Prisma.sql`
              SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
                COUNT(*) FILTER (WHERE status = 'ACTIVE' AND end_date <= NOW() + INTERVAL '7 days')::int AS expiring_soon
              FROM button_rentals
              WHERE customer_id = ${customerId}
            `)
          : [{ total: 0, active: 0, expiring_soon: 0 }],

        this.prisma.notification.count({
          where: {
            userId,
            readAt: null,
          },
        }),
      ]);

    const sum = ordersSummaryRows[0] || {
      total: 0,
      pending: 0,
      delivering: 0,
      completed: 0,
      cancelled: 0,
      total_spent: 0,
    };
    const dev = devicesRows[0] || { total: 0, active: 0, low_battery: 0 };
    const rent = rentalsRows[0] || { total: 0, active: 0, expiring_soon: 0 };

    return {
      ordersSummary: {
        total: this.toNumber(sum.total),
        pending: this.toNumber(sum.pending),
        delivering: this.toNumber(sum.delivering),
        completed: this.toNumber(sum.completed),
        cancelled: this.toNumber(sum.cancelled),
        totalSpent: this.toNumber(sum.total_spent),
      },
      recentOrders: recentOrdersRows.map((o) => ({
        orderId: o.order_id.toString(),
        orderCode: o.order_code,
        orderStatus: o.order_status,
        totalAmount: this.toNumber(o.total_amount),
        orderDate: o.order_date,
        storeId: o.store_id.toString(),
        storeName: o.store_name,
        itemsCount: this.toNumber(o.items_count),
      })),
      connectedStores: connectedStoresRows.map((s) => ({
        storeId: s.store_id.toString(),
        name: s.name,
        code: s.code,
        logoUrl: s.logo_url,
      })),
      devices: {
        total: this.toNumber(dev.total),
        active: this.toNumber(dev.active),
        lowBattery: this.toNumber(dev.low_battery),
      },
      rentals: {
        total: this.toNumber(rent.total),
        active: this.toNumber(rent.active),
        expiringSoon: this.toNumber(rent.expiring_soon),
      },
      unreadNotificationsCount: unreadNotifCount,
    };
  }

  async getCustomerOrdersAnalytics(
    userId: bigint,
    dateRange: { fromDate?: Date; toDateExclusive?: Date } = {},
  ) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;
    if (!customerId) {
      return { timeline: [], statusBreakdown: [], topProducts: [] };
    }

    const conditions: Prisma.Sql[] = [Prisma.sql`o.customer_id = ${customerId}`];
    if (dateRange.fromDate) conditions.push(Prisma.sql`o.order_date >= ${dateRange.fromDate}`);
    if (dateRange.toDateExclusive) conditions.push(Prisma.sql`o.order_date < ${dateRange.toDateExclusive}`);
    const whereClause = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;

    const [timelineRows, statusRows, topProductRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ period: string; count: number; spent: any }>>(Prisma.sql`
        SELECT
          to_char(date_trunc('day', o.order_date AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'YYYY-MM-DD') AS period,
          COUNT(*)::int AS count,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.order_status IN ('DELIVERED', 'COMPLETED')), 0)::numeric AS spent
        FROM orders o
        ${whereClause}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
      this.prisma.$queryRaw<Array<{ order_status: string; count: number }>>(Prisma.sql`
        SELECT
          o.order_status,
          COUNT(*)::int AS count
        FROM orders o
        ${whereClause}
        GROUP BY 1
      `),
      this.prisma.$queryRaw<Array<{ product_name: string; total_quantity: number; total_spent: any }>>(Prisma.sql`
        SELECT
          oi.product_name_snapshot AS product_name,
          SUM(oi.quantity)::int AS total_quantity,
          SUM(oi.item_subtotal)::numeric AS total_spent
        FROM order_item oi
        JOIN orders o ON o.order_id = oi.order_id
        ${whereClause}
        GROUP BY 1
        ORDER BY total_quantity DESC
        LIMIT 10
      `),
    ]);

    return {
      timeline: timelineRows.map((t) => ({
        period: t.period,
        count: this.toNumber(t.count),
        spent: this.toNumber(t.spent),
      })),
      statusBreakdown: statusRows.map((s) => ({
        status: s.order_status,
        count: this.toNumber(s.count),
      })),
      topProducts: topProductRows.map((p) => ({
        productName: p.product_name,
        totalQuantity: this.toNumber(p.total_quantity),
        totalSpent: this.toNumber(p.total_spent),
      })),
    };
  }

  async getCustomerDevicesAnalytics(userId: bigint) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;
    if (!customerId) return { devices: [] };

    const devices = await this.prisma.ioTButton.findMany({
      where: { customerId },
      include: {
        store: { select: { storeId: true, name: true, code: true } },
        deployedTemplate: { select: { templateId: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      devices: devices.map((d) => ({
        buttonId: d.buttonId.toString(),
        deviceId: d.deviceId,
        buttonCode: d.buttonCode,
        buttonName: d.buttonName,
        status: d.status,
        batteryLevel: d.batteryLevel,
        storeId: d.storeId.toString(),
        storeName: d.store?.name || null,
        deployedTemplate: d.deployedTemplate?.name || null,
        installedAt: d.installedAt,
      })),
    };
  }

  async getCustomerRentalsAnalytics(userId: bigint) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;
    if (!customerId) return { rentals: [] };

    const rentals = await this.prisma.buttonRental.findMany({
      where: { customerId },
      include: {
        package: true,
        buttons: { select: { buttonId: true, deviceId: true, buttonCode: true, status: true } },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      rentals: rentals.map((r) => ({
        rentalId: r.rentalId.toString(),
        status: r.status,
        packageName: r.package?.packageName || null,
        monthlyPrice: this.toNumber(r.package?.monthlyPrice),
        depositAmount: this.toNumber(r.depositAmount),
        totalRentAmount: this.toNumber(r.totalRentAmount),
        startDate: r.startDate,
        endDate: r.endDate,
        assignedButtonsCount: r.buttons?.length || 0,
        buttons: r.buttons?.map((b) => ({
          buttonId: b.buttonId.toString(),
          deviceId: b.deviceId,
          buttonCode: b.buttonCode,
          status: b.status,
        })) || [],
      })),
    };
  }

  async createCustomerBankAccount(data: {
    customerId: bigint;
    bankBin: string;
    bankCode?: string;
    bankName: string;
    accountNumberEncrypted: string;
    accountNumberHash: string;
    accountNumberMasked: string;
    accountName: string;
    isDefault?: boolean;
    verificationStatus?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // Lock customer profile exclusively so concurrent creations for the same customer are strictly serialized, even if no bank accounts exist yet
      await tx.$queryRaw`
        SELECT customer_id FROM customer_profile
        WHERE customer_id = ${data.customerId}
        FOR UPDATE
      `;

      const existingVerifiedDefault =
        typeof tx.customerBankAccount?.findFirst === 'function'
          ? await tx.customerBankAccount.findFirst({
            where: {
              customerId: data.customerId,
              isDefault: true,
              verificationStatus: 'VERIFIED',
            },
          })
          : null;
      const willBeVerified = data.verificationStatus === 'VERIFIED';
      const shouldBeDefault = Boolean(data.isDefault) && (willBeVerified || !existingVerifiedDefault);

      if (shouldBeDefault) {
        await tx.customerBankAccount.updateMany({
          where: { customerId: data.customerId },
          data: { isDefault: false },
        });
      }

      try {
        return await tx.customerBankAccount.create({
          data: {
            customerId: data.customerId,
            bankBin: data.bankBin,
            bankCode: data.bankCode,
            bankName: data.bankName,
            accountNumberEncrypted: data.accountNumberEncrypted,
            accountNumberHash: data.accountNumberHash,
            accountNumberMasked: data.accountNumberMasked,
            accountName: data.accountName,
            isDefault: shouldBeDefault,
            verificationStatus: data.verificationStatus || 'PENDING',
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2002') {
          throw new ConflictException('Tài khoản ngân hàng này đã tồn tại trong hồ sơ của bạn');
        }
        throw err;
      }
    });
  }

  async findCustomerBankAccountById(customerId: bigint, accountId: bigint) {
    return this.prisma.customerBankAccount.findFirst({
      where: { id: accountId, customerId },
      select: {
        id: true,
        customerId: true,
        bankBin: true,
        bankCode: true,
        bankName: true,
        accountNumberMasked: true,
        accountNumberHash: true,
        accountName: true,
        verificationStatus: true,
        isDefault: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async verifyCustomerBankAccount(customerId: bigint, accountId: bigint, status: string = 'VERIFIED') {
    return this.prisma.customerBankAccount.updateMany({
      where: { id: accountId, customerId },
      data: { verificationStatus: status, updatedAt: new Date() },
    });
  }

  async setDefaultCustomerBankAccount(customerId: bigint, accountId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT customer_id FROM customer_profile
        WHERE customer_id = ${customerId}
        FOR UPDATE
      `;

      await tx.customerBankAccount.updateMany({
        where: { customerId },
        data: { isDefault: false },
      });

      return tx.customerBankAccount.update({
        where: { id: accountId, customerId },
        data: { isDefault: true, updatedAt: new Date() },
      });
    });
  }

  async deleteCustomerBankAccount(customerId: bigint, accountId: bigint) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Check pending deposit refunds
      const [pendingDepositRefunds, pendingPaymentRefundObligations] = await Promise.all([
        tx.depositRefund.count({
          where: {
            bankAccountId: accountId,
            status: { in: ['PENDING_APPROVAL', 'PENDING', 'PROCESSING', 'PENDING_PAYOUT'] },
          },
        }),
        tx.paymentRefundObligation.count({
          where: {
            customerBankAccountId: accountId,
            status: {
              in: [
                'PENDING_RECIPIENT_VERIFICATION',
                'READY_FOR_PAYOUT',
                'PROCESSING',
                'PENDING_RECONCILIATION',
              ],
            },
          },
        }),
      ]);
      const pendingRefunds = pendingDepositRefunds + pendingPaymentRefundObligations;
      if (pendingRefunds > 0) {
        throw new BadRequestException('Không thể xóa tài khoản ngân hàng đang có yêu cầu hoàn cọc chưa hoàn tất');
      }

      // 2. Check active refund obligations
      const activeObligations = await tx.customerBankRefundObligation.count({
        where: {
          refundStatus: { in: ['PENDING_REFUND', 'PROCESSING_REFUND', 'PENDING_MANUAL_REFUND'] },
          inboundTransaction: {
            proof: { accountId },
          },
        },
      });
      if (activeObligations > 0) {
        throw new BadRequestException('Không thể xóa tài khoản ngân hàng đang có nghĩa vụ hoàn tiền chưa hoàn tất');
      }

      // 3. Check active verification sessions
      const activeSessions = await tx.customerBankVerificationProof.count({
        where: {
          accountId,
          sessionStatus: 'ACTIVE',
        },
      });
      if (activeSessions > 0) {
        throw new BadRequestException('Không thể xóa tài khoản ngân hàng đang có phiên xác minh chưa hoàn tất');
      }

      // 4. Clean up inactive verification proofs without inbound transactions
      await tx.customerBankVerificationProof.deleteMany({
        where: {
          accountId,
          inboundTransactions: { none: {} },
        },
      });

      // 5. If there are still proofs (having financial inbound transactions), prevent deletion to protect financial audit log
      const remainingProofs = await tx.customerBankVerificationProof.count({
        where: { accountId },
      });
      if (remainingProofs > 0) {
        throw new BadRequestException('Không thể xóa tài khoản ngân hàng đã có lịch sử giao dịch đối soát tài chính');
      }

      return tx.customerBankAccount.delete({
        where: { id: accountId, customerId },
      });
    });
  }

  async createBankVerificationProof(data: {
    proofReference: string;
    customerId: bigint;
    accountId: bigint;
    bankBin: string;
    accountNumberHash: string;
    status?: string;
    provider?: string;
    expiresAt: Date;
  }) {
    return this.prisma.customerBankVerificationProof.create({
      data: {
        proofReference: data.proofReference,
        customerId: data.customerId,
        accountId: data.accountId,
        bankBin: data.bankBin,
        accountNumberHash: data.accountNumberHash,
        status: data.status || 'PENDING',
        provider: data.provider || 'PAYOS',
        expiresAt: data.expiresAt,
      },
    });
  }

  async findBankVerificationProof(proofReference: string) {
    return this.prisma.customerBankVerificationProof.findUnique({
      where: { proofReference },
    });
  }

  async confirmBankVerificationProof(params: {
    proofReference: string;
    status: 'SUCCESS' | 'FAILED';
    providerEventId?: string;
    expectedBinding?: {
      customerId?: bigint;
      accountId?: bigint;
      bankBin?: string;
      accountNumberHash?: string;
    };
  }) {
    return this.prisma.$transaction(async (tx) => {
      const [proof] = await tx.$queryRaw<Array<{
        id: bigint;
        customer_id: bigint;
        account_id: bigint;
        bank_bin: string;
        account_number_hash: string;
        status: string;
        expires_at: Date;
        used_at: Date | null;
      }>>`
        SELECT id, customer_id, account_id, bank_bin, account_number_hash, status, expires_at, used_at
        FROM customer_bank_verification_proofs
        WHERE proof_reference = ${params.proofReference}
        FOR UPDATE
      `;
      if (!proof) {
        throw new NotFoundException('Không tìm thấy phiên xác minh ngân hàng');
      }

      // 1. Guard against updating already consumed proofs
      if (proof.used_at !== null) {
        throw new ConflictException('Bằng chứng xác minh đã được sử dụng trước đó (đã tiêu thụ). Không thể thay đổi trạng thái.');
      }

      // 2. Validate binding if caller provided expectedBinding
      if (params.expectedBinding) {
        if (
          (params.expectedBinding.customerId && proof.customer_id.toString() !== params.expectedBinding.customerId.toString()) ||
          (params.expectedBinding.accountId && proof.account_id.toString() !== params.expectedBinding.accountId.toString()) ||
          (params.expectedBinding.bankBin && proof.bank_bin !== params.expectedBinding.bankBin) ||
          (params.expectedBinding.accountNumberHash && proof.account_number_hash !== params.expectedBinding.accountNumberHash)
        ) {
          throw new BadRequestException('Thông tin xác minh từ provider không khớp với phiên đã khởi tạo');
        }
      }

      // 3. Guard against expired proof
      if (new Date(proof.expires_at).getTime() <= Date.now()) {
        throw new BadRequestException('Phiên xác minh đã hết hạn');
      }

      // 4. Idempotency: duplicate callback with the same status returns current record without error
      if (proof.status === params.status) {
        return tx.customerBankVerificationProof.findUnique({
          where: { id: proof.id },
        });
      }

      // 5. Terminal state guard: only allow transition from PENDING -> SUCCESS | FAILED
      if (proof.status !== 'PENDING') {
        throw new ConflictException(
          `Phiên xác minh đã ở trạng thái kết thúc (${proof.status}). Không thể thay đổi sang ${params.status} (chặn callback trái thứ tự / mâu thuẫn).`,
        );
      }

      return tx.customerBankVerificationProof.update({
        where: { id: proof.id },
        data: { status: params.status, updatedAt: new Date() },
      });
    });
  }

  async consumeBankVerificationProofTx(params: {
    proofReference: string;
    customerId: bigint;
    accountId: bigint;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock customer bank account row exclusively FIRST (consistent lock hierarchy: account -> proof)
      const [account] = await tx.$queryRaw<Array<{
        id: bigint;
        customer_id: bigint;
        bank_bin: string;
        account_number_hash: string;
        verification_status: string;
      }>>`
        SELECT id, customer_id, bank_bin, account_number_hash, verification_status
        FROM customer_bank_accounts
        WHERE id = ${params.accountId} AND customer_id = ${params.customerId}
        FOR UPDATE
      `;
      if (!account) {
        throw new NotFoundException('Tài khoản ngân hàng không tồn tại hoặc không thuộc sở hữu của bạn');
      }

      // Check idempotent early return if already VERIFIED
      if (account.verification_status === 'VERIFIED') {
        return { alreadyVerified: true };
      }

      // 2. Lock proof row exclusively SECOND
      const [proof] = await tx.$queryRaw<Array<{
        id: bigint;
        customer_id: bigint;
        account_id: bigint;
        bank_bin: string;
        account_number_hash: string;
        status: string;
        expires_at: Date;
        used_at: Date | null;
      }>>`
        SELECT id, customer_id, account_id, bank_bin, account_number_hash, status, expires_at, used_at
        FROM customer_bank_verification_proofs
        WHERE proof_reference = ${params.proofReference}
        FOR UPDATE
      `;
      if (!proof) {
        throw new BadRequestException('Bằng chứng xác minh không tồn tại hoặc không hợp lệ');
      }

      // 3. In-transaction validation of all bindings & invariants
      if (proof.customer_id.toString() !== params.customerId.toString()) {
        throw new BadRequestException('Bằng chứng xác minh không thuộc về khách hàng này');
      }
      if (proof.account_id.toString() !== params.accountId.toString()) {
        throw new BadRequestException('Bằng chứng xác minh không khớp với tài khoản ngân hàng này');
      }
      if (proof.bank_bin !== account.bank_bin) {
        throw new BadRequestException('Bằng chứng xác minh không khớp với mã ngân hàng (BIN)');
      }
      if (proof.account_number_hash !== account.account_number_hash) {
        throw new BadRequestException('Bằng chứng xác minh không khớp với số tài khoản ngân hàng');
      }
      if (proof.status !== 'SUCCESS') {
        throw new BadRequestException(
          `Bằng chứng xác minh đang ở trạng thái ${proof.status} (chưa được đối tác/ngân hàng xác nhận). Không thể hoàn tất xác minh.`,
        );
      }
      if (new Date(proof.expires_at).getTime() <= Date.now()) {
        throw new BadRequestException('Bằng chứng xác minh đã hết hạn');
      }
      if (proof.used_at !== null) {
        throw new ConflictException('Bằng chứng xác minh đã được sử dụng trước đó (Anti-replay)');
      }

      // 4. Atomic conditional update (CAS) for single-use proof consumption
      const affectedProofs = await tx.$executeRaw`
        UPDATE customer_bank_verification_proofs
        SET used_at = NOW(), updated_at = NOW()
        WHERE id = ${proof.id}
          AND customer_id = ${params.customerId}
          AND account_id = ${params.accountId}
          AND status = 'SUCCESS'
          AND used_at IS NULL
          AND expires_at > NOW()
      `;
      if (affectedProofs !== 1) {
        throw new ConflictException('Xung đột đồng thời: Bằng chứng xác minh đã được tiêu thụ bởi yêu cầu khác hoặc đã hết hạn');
      }

      // 5. Update bank account status to VERIFIED & promote default/obligations if applicable
      const affectedAccounts = await tx.$executeRaw`
        UPDATE customer_bank_accounts
        SET verification_status = 'VERIFIED', updated_at = NOW()
        WHERE id = ${params.accountId} AND customer_id = ${params.customerId}
      `;
      if (affectedAccounts !== 1) {
        throw new ConflictException('Không thể cập nhật trạng thái tài khoản ngân hàng');
      }

      await this.promoteVerifiedBankSideEffectsInTx(tx, params.customerId, params.accountId);

      return { alreadyVerified: false };
    });
  }

  private async promoteVerifiedBankSideEffectsInTx(tx: any, customerId: bigint, accountId: bigint) {
    if (!tx?.customerBankAccount?.findUnique || !tx?.paymentRefundObligation?.updateMany) return;
    const account = await tx.customerBankAccount.findUnique({ where: { id: accountId } });
    if (!account) return;

    const existingVerifiedDefault =
      typeof tx.customerBankAccount?.findFirst === 'function'
        ? await tx.customerBankAccount.findFirst({
          where: {
            customerId,
            isDefault: true,
            verificationStatus: 'VERIFIED',
            id: { not: accountId },
          },
        })
        : null;
    if (!existingVerifiedDefault && !account.isDefault) {
      await tx.customerBankAccount.updateMany({
        where: { customerId },
        data: { isDefault: false },
      });
      await tx.customerBankAccount.update({
        where: { id: accountId },
        data: { isDefault: true, updatedAt: new Date() },
      });
    }

    if (account.bankBin && account.accountNumberEncrypted && account.accountNumberHash) {
      await tx.paymentRefundObligation.updateMany({
        where: {
          order: { customerId },
          status: 'PENDING_RECIPIENT_VERIFICATION',
          recipientVerificationStatus: { in: ['CUSTOMER_NO_VERIFIED_BANK', 'SOURCE_INSUFFICIENT'] },
        },
        data: {
          status: 'READY_FOR_PAYOUT',
          recipientVerificationStatus: 'VERIFIED_MATCHED_SOURCE',
          customerBankAccountId: account.id,
          targetBankBin: account.bankBin,
          targetAccountEncrypted: account.accountNumberEncrypted,
          targetAccountHash: account.accountNumberHash,
          targetAccountMasked: account.accountNumberMasked,
          targetAccountName: account.accountName,
          snapshotLockedAt: new Date(),
          failureReason: null,
          verificationNote: 'Tài khoản ngân hàng khách hàng vừa hoàn tất xác minh sở hữu',
        },
      });
    }
  }

  async findCustomerBankAccounts(customerId: bigint) {
    return this.prisma.customerBankAccount.findMany({
      where: { customerId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        customerId: true,
        bankBin: true,
        bankCode: true,
        bankName: true,
        accountNumberMasked: true,
        accountName: true,
        verificationStatus: true,
        isDefault: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async findActiveVerificationSessionByAccount(customerId: bigint, accountId: bigint) {
    return this.prisma.customerBankVerificationProof.findFirst({
      where: {
        customerId,
        accountId,
        sessionStatus: 'ACTIVE',
        expiresAt: { gt: new Date() },
        usedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        inboundTransactions: true,
      },
    });
  }

  async getOrCreatePennyVerificationSessionTx(data: {
    customerId: bigint;
    accountId: bigint;
    bankBin: string;
    accountNumberHash: string;
    expiresAt: Date;
    generateOrderCode: () => bigint;
    generateProofReference: () => string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock customer bank account exclusively FIRST (consistent lock hierarchy: account -> proof)
      const [account] = await tx.$queryRaw<Array<{ id: bigint; customer_id: bigint; verification_status: string }>>`
        SELECT id, customer_id, verification_status
        FROM customer_bank_accounts
        WHERE id = ${data.accountId} AND customer_id = ${data.customerId}
        FOR UPDATE
      `;
      if (!account) {
        throw new NotFoundException('Tài khoản ngân hàng không tồn tại');
      }

      // 2. Check for active, unexpired, unused session under lock
      const activeSessions = await tx.$queryRaw<Array<{
        id: bigint;
        proof_reference: string;
        payment_order_code: bigint | null;
        payment_checkout_url: string | null;
        payment_link_id: string | null;
        payment_qr_code: string | null;
        session_status: string;
        verification_status: string;
        expires_at: Date;
      }>>`
        SELECT id, proof_reference, payment_order_code, payment_checkout_url, payment_link_id, payment_qr_code,
               session_status, verification_status, expires_at
        FROM customer_bank_verification_proofs
        WHERE customer_id = ${data.customerId}
          AND account_id = ${data.accountId}
          AND session_status = 'ACTIVE'
          AND expires_at > NOW()
          AND used_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;

      if (activeSessions && activeSessions.length > 0) {
        const existing = activeSessions[0];
        return {
          session: {
            id: existing.id,
            proofReference: existing.proof_reference,
            customerId: data.customerId,
            accountId: data.accountId,
            paymentOrderCode: existing.payment_order_code,
            paymentLinkId: existing.payment_link_id,
            paymentCheckoutUrl: existing.payment_checkout_url,
            paymentQrCode: existing.payment_qr_code,
            sessionStatus: existing.session_status,
            verificationStatus: existing.verification_status,
            expiresAt: existing.expires_at,
          },
          isReused: true,
        };
      }

      // 3. Create fresh session with stable orderCode BEFORE calling provider
      const paymentOrderCode = data.generateOrderCode();
      const proofReference = data.generateProofReference();

      const created = await tx.customerBankVerificationProof.create({
        data: {
          proofReference,
          customerId: data.customerId,
          accountId: data.accountId,
          bankBin: data.bankBin,
          accountNumberHash: data.accountNumberHash,
          status: 'PENDING',
          sessionStatus: 'ACTIVE',
          verificationStatus: 'PENDING',
          paymentOrderCode,
          paymentLinkId: null,
          paymentCheckoutUrl: null,
          paymentQrCode: null,
          expiresAt: data.expiresAt,
        },
      });

      return {
        session: {
          id: created.id,
          proofReference: created.proofReference,
          customerId: created.customerId,
          accountId: created.accountId,
          paymentOrderCode: created.paymentOrderCode,
          paymentLinkId: created.paymentLinkId,
          paymentCheckoutUrl: created.paymentCheckoutUrl,
          paymentQrCode: created.paymentQrCode,
          sessionStatus: created.sessionStatus,
          verificationStatus: created.verificationStatus,
          expiresAt: created.expiresAt,
        },
        isReused: false,
      };
    });
  }

  async attachPaymentLinkToSessionCAS(
    sessionId: bigint,
    paymentLinkId: string,
    paymentCheckoutUrl: string,
    paymentQrCode?: string | null,
  ) {
    const updateData: any = {
      paymentLinkId,
      paymentCheckoutUrl,
      updatedAt: new Date(),
    };
    if (paymentQrCode !== undefined && paymentQrCode !== null && paymentQrCode.trim()) {
      updateData.paymentQrCode = paymentQrCode.trim();
    }
    const updated = await this.prisma.customerBankVerificationProof.updateMany({
      where: {
        id: sessionId,
        sessionStatus: 'ACTIVE',
        OR: [
          { paymentCheckoutUrl: null },
          { paymentCheckoutUrl: paymentCheckoutUrl },
        ],
      },
      data: updateData,
    });
    return updated.count > 0;
  }

  async createPennyVerificationSession(data: {
    proofReference: string;
    customerId: bigint;
    accountId: bigint;
    bankBin: string;
    accountNumberHash: string;
    paymentOrderCode: bigint;
    paymentLinkId?: string;
    paymentCheckoutUrl?: string;
    expiresAt: Date;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock on customer bank account to prevent concurrent session creation races
      const [account] = await tx.$queryRaw<Array<{ id: bigint; customer_id: bigint; verification_status: string }>>`
        SELECT id, customer_id, verification_status
        FROM customer_bank_accounts
        WHERE id = ${data.accountId} AND customer_id = ${data.customerId}
        FOR UPDATE
      `;
      if (!account) {
        throw new NotFoundException('Tài khoản ngân hàng không tồn tại');
      }

      // 2. Check for active, unexpired, unused session under lock
      const activeSessions = await tx.$queryRaw<Array<{
        id: bigint;
        proof_reference: string;
        payment_order_code: bigint | null;
        payment_checkout_url: string | null;
        payment_link_id: string | null;
        session_status: string;
        verification_status: string;
        expires_at: Date;
      }>>`
        SELECT id, proof_reference, payment_order_code, payment_checkout_url, payment_link_id,
               session_status, verification_status, expires_at
        FROM customer_bank_verification_proofs
        WHERE customer_id = ${data.customerId}
          AND account_id = ${data.accountId}
          AND session_status = 'ACTIVE'
          AND expires_at > NOW()
          AND used_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;

      if (activeSessions && activeSessions.length > 0) {
        const existing = activeSessions[0];
        return {
          id: existing.id,
          proofReference: existing.proof_reference,
          customerId: data.customerId,
          accountId: data.accountId,
          paymentOrderCode: existing.payment_order_code,
          paymentLinkId: existing.payment_link_id,
          paymentCheckoutUrl: existing.payment_checkout_url,
          sessionStatus: existing.session_status,
          verificationStatus: existing.verification_status,
          expiresAt: existing.expires_at,
          isReused: true,
        };
      }

      // 3. Create fresh session
      const created = await tx.customerBankVerificationProof.create({
        data: {
          proofReference: data.proofReference,
          customerId: data.customerId,
          accountId: data.accountId,
          bankBin: data.bankBin,
          accountNumberHash: data.accountNumberHash,
          status: 'PENDING',
          sessionStatus: 'ACTIVE',
          verificationStatus: 'PENDING',
          paymentOrderCode: data.paymentOrderCode,
          paymentLinkId: data.paymentLinkId,
          paymentCheckoutUrl: data.paymentCheckoutUrl,
          expiresAt: data.expiresAt,
        },
      });

      return {
        id: created.id,
        proofReference: created.proofReference,
        customerId: created.customerId,
        accountId: created.accountId,
        paymentOrderCode: created.paymentOrderCode,
        paymentLinkId: created.paymentLinkId,
        paymentCheckoutUrl: created.paymentCheckoutUrl,
        sessionStatus: created.sessionStatus,
        verificationStatus: created.verificationStatus,
        expiresAt: created.expiresAt,
        isReused: false,
      };
    });
  }

  async findVerificationSessionByOrderCode(orderCode: bigint) {
    return this.prisma.customerBankVerificationProof.findUnique({
      where: { paymentOrderCode: orderCode },
      include: {
        customer: true,
        bankAccount: true,
        inboundTransactions: true,
      },
    });
  }

  async findVerificationSessionById(sessionId: bigint) {
    return this.prisma.customerBankVerificationProof.findUnique({
      where: { id: sessionId },
      include: {
        customer: true,
        bankAccount: true,
        inboundTransactions: {
          include: {
            refundObligation: true,
          },
        },
      },
    });
  }

  async findLatestVerificationSessionByAccount(customerId: bigint, accountId: bigint) {
    return this.prisma.customerBankVerificationProof.findFirst({
      where: { customerId, accountId },
      orderBy: { createdAt: 'desc' },
      include: {
        inboundTransactions: {
          include: {
            refundObligation: true,
          },
        },
      },
    });
  }

  async findVerificationSessionsHistory(customerId: bigint, skip = 0, take = 20) {
    const [items, total] = await Promise.all([
      this.prisma.customerBankVerificationProof.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          bankAccount: true,
          inboundTransactions: {
            include: {
              refundObligation: true,
            },
          },
        },
      }),
      this.prisma.customerBankVerificationProof.count({
        where: { customerId },
      }),
    ]);
    return { items, total };
  }

  async findInboundTransactionByProviderRef(provider: string, channel: string, ref: string) {
    return this.prisma.customerBankInboundTransaction.findUnique({
      where: {
        provider_channel_providerTransactionRef: {
          provider,
          channel,
          providerTransactionRef: ref,
        },
      },
      include: {
        refundObligation: true,
      },
    });
  }

  async flagConflictingInboundTransaction(txId: bigint, reconciliationFlag: string) {
    return this.prisma.$transaction(async (tx) => {
      // Same lock order as dispatch: obligation first. In-flight attempts remain reconcilable.
      await tx.$queryRaw`SELECT id FROM customer_bank_refund_obligations
        WHERE inbound_transaction_id = ${txId} ORDER BY id FOR UPDATE`;
      const inbound = await tx.customerBankInboundTransaction.update({
        where: { id: txId }, data: { reconciliationFlag },
      });
      await tx.customerBankRefundObligation.updateMany({
        where: {
          inboundTransactionId: txId, activePayoutAttemptId: null,
          refundStatus: { in: ['PENDING_REFUND', 'PROCESSING_REFUND'] }
        },
        data: { refundStatus: 'PENDING_MANUAL_REFUND', failureReason: reconciliationFlag },
      });
      return inbound;
    });
  }

  /**
   * Quy trình ghép các quan sát (observations) cụ thể vào một giao dịch xác định (confirmed receipt)
   * - Bắt buộc nhận danh sách observationIds cụ thể, không được tự động quét toàn bộ phiên.
   * - Khóa và xác minh các observation: phải thuộc cùng phiên, chưa từng được ghép (merged_into_inbound_id IS NULL),
   *   không bị chuyển liên kết sang giao dịch khác.
   * - Kiểm tra Idempotency: nếu cùng confirmedTransactionRef đã tồn tại, kiểm tra tính nhất quán dữ liệu và trả kết quả cũ,
   *   tuyệt đối không tạo thêm nghĩa vụ hoàn tiền (obligation) mới.
   * - ĐÚNG THỨ TỰ KHÓA VÀ LOGIC XÁC NHẬN CỦA LUỒNG NHẬN TIỀN:
   *   1. Khóa customer_bank_accounts trước (account FOR UPDATE)
   *   2. Khóa customer_bank_verification_proofs sau (proof FOR UPDATE)
   *   3. Kiểm tra binding: BIN, accountHash, 2.000đ, expiresAt, usedAt, single-use.
   *   4. Chỉ khi ĐỦ TẤT CẢ ĐIỀU KIỆN mới kích hoạt tài khoản qua CAS. Nếu thiếu/sai điều kiện:
   *      vẫn ghi nhận confirmed receipt + obligation hoàn trả, nhưng KHÔNG xác nhận tài khoản!
   * - Lưu liên kết ghép bằng FK (merged_into_inbound_id) và cập nhật match_decision = 'MERGED_INTO_CONFIRMED'.
   */
  async reconcileObservationsIntoConfirmedReceiptTx(params: {
    sessionId: bigint;
    observationIds: bigint[];
    confirmedTransactionRef: string;
    provider?: string;
    channel?: string;
    amount: number | string;
    receivedAt?: Date;
    sourceBankBin?: string | null;
    sourceAccountMasked?: string | null;
    sourceAccountHash?: string | null;
    sourceAccountEncrypted?: string | null;
    sourceAccountName?: string | null;
    rawPayloadChecksum?: string | null;
  }) {
    const provider = params.provider || 'PAYOS';
    const channel = params.channel || 'PAYOS_WEBHOOK';
    const confirmedRef = params.confirmedTransactionRef.trim();
    const amountNum = Number(params.amount);
    const receivedAt = params.receivedAt || new Date();

    if (!Array.isArray(params.observationIds) || params.observationIds.length === 0) {
      throw new BadRequestException('Danh sách observationIds cần ghép không được rỗng');
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Khóa và lấy thông tin phiên & tài khoản ngân hàng (account -> proof lock order)
      const proofMeta = await tx.customerBankVerificationProof.findUnique({
        where: { id: params.sessionId },
        select: { accountId: true, customerId: true },
      });
      if (!proofMeta) {
        throw new NotFoundException('Không tìm thấy phiên xác minh');
      }

      // 1a. Khóa tài khoản ngân hàng TRƯỚC (account FOR UPDATE)
      const [lockedAccount] = await tx.$queryRaw<Array<{
        id: bigint;
        customer_id: bigint;
        bank_bin: string;
        account_number_hash: string;
        verification_status: string;
      }>>`
        SELECT id, customer_id, bank_bin, account_number_hash, verification_status
        FROM customer_bank_accounts
        WHERE id = ${proofMeta.accountId} AND customer_id = ${proofMeta.customerId}
        FOR UPDATE
      `;
      if (!lockedAccount) {
        throw new NotFoundException('Tài khoản ngân hàng không tồn tại');
      }

      // 1b. Khóa phiên xác minh SAU (proof FOR UPDATE)
      const [lockedSession] = await tx.$queryRaw<Array<{
        id: bigint;
        customer_id: bigint;
        account_id: bigint;
        bank_bin: string;
        account_number_hash: string;
        session_status: string;
        verification_status: string;
        expires_at: Date;
        used_at: Date | null;
      }>>`
        SELECT id, customer_id, account_id, bank_bin, account_number_hash,
               session_status, verification_status, expires_at, used_at
        FROM customer_bank_verification_proofs
        WHERE id = ${params.sessionId}
        FOR UPDATE
      `;
      if (!lockedSession) {
        throw new NotFoundException('Không tìm thấy phiên xác minh');
      }

      // 2. KHÓA VÀ KIỂM TRA TỪNG OBSERVATION CỤ THỂ ĐƯỢC YÊU CẦU
      const observations = await tx.$queryRaw<Array<{
        id: bigint;
        proof_id: bigint | null;
        provider: string;
        channel: string;
        provider_transaction_ref: string;
        amount: string;
        source_bank_bin: string | null;
        source_account_hash: string | null;
        source_account_masked: string | null;
        merged_into_inbound_id: bigint | null;
        match_decision: string;
        reconciliation_flag: string | null;
      }>>`
        SELECT id, proof_id, provider, channel, provider_transaction_ref, amount,
               source_bank_bin, source_account_hash, source_account_masked,
               merged_into_inbound_id, match_decision, reconciliation_flag
        FROM customer_bank_inbound_transactions
        WHERE id = ANY(${params.observationIds}::bigint[])
        FOR UPDATE
      `;

      // 2a. Kiểm tra đủ tất cả ID yêu cầu phải tồn tại
      if (observations.length !== params.observationIds.length) {
        throw new NotFoundException('Một hoặc nhiều bản ghi observation không tồn tại trong hệ thống');
      }

      // 3. KIỂM TRA TÍNH HỢP LỆ VÀ ĐỐI CHIẾU DỮ LIỆU CỦA TỪNG OBSERVATION VỚI BẰNG CHỨNG XÁC NHẬN
      for (const obs of observations) {
        // a) Phải thuộc đúng session này
        if (!obs.proof_id || obs.proof_id.toString() !== params.sessionId.toString()) {
          throw new BadRequestException(
            `Quan sát #${obs.id} không thuộc về phiên xác minh #${params.sessionId}`,
          );
        }

        // b) Phải là bản ghi quan sát hợp lệ
        const isObsRecord =
          obs.reconciliation_flag === 'FLAGGED_MISSING_PROVIDER_REF' ||
          obs.match_decision === 'MISSING_TRANSACTION_REF' ||
          obs.provider_transaction_ref.startsWith('UNREF_OBS_') ||
          obs.match_decision === 'MERGED_INTO_CONFIRMED';
        if (!isObsRecord) {
          throw new BadRequestException(
            `Bản ghi #${obs.id} (${obs.provider_transaction_ref}) không phải là quan sát đối soát hợp lệ để ghép`,
          );
        }

        // c) Đối chiếu Provider và Channel
        if (obs.provider !== provider) {
          throw new ConflictException(
            `Quan sát #${obs.id} có provider (${obs.provider}) không khớp với giao dịch xác nhận (${provider})`,
          );
        }
        if (obs.channel !== channel) {
          throw new ConflictException(
            `Quan sát #${obs.id} có channel (${obs.channel}) không khớp với kênh giao dịch xác nhận (${channel})`,
          );
        }

        // d) ĐỐI CHIẾU SỐ TIỀN: Không được ghép các khoản khác số tiền vào cùng một giao dịch
        if (Number(obs.amount) !== amountNum) {
          throw new ConflictException(
            `Số tiền của quan sát #${obs.id} (${obs.amount}đ) không khớp với giao dịch xác nhận (${amountNum}đ). Không thể tự động ghép các khoản khác số tiền.`,
          );
        }

        // e) ĐỐI CHIẾU TÀI KHOẢN NGUỒN (nếu observation có thông tin)
        if (params.sourceBankBin && obs.source_bank_bin && bankEvidenceKey(obs.source_bank_bin) !== bankEvidenceKey(params.sourceBankBin)) {
          throw new ConflictException(
            `Mã BIN nguồn của quan sát #${obs.id} (${obs.source_bank_bin}) mâu thuẫn với chứng từ xác nhận (${params.sourceBankBin})`,
          );
        }
        if (
          params.sourceAccountHash &&
          obs.source_account_hash &&
          obs.source_account_hash !== params.sourceAccountHash
        ) {
          throw new ConflictException(
            `Tài khoản nguồn của quan sát #${obs.id} mâu thuẫn với chứng từ xác nhận`,
          );
        }
      }

      // 4. KIỂM TRA NẾU GIAO DỊCH XÁC NHẬN ĐÃ TỒN TẠI (Idempotency hoặc Bổ sung liên kết)
      const existingInbound = await tx.customerBankInboundTransaction.findUnique({
        where: {
          provider_channel_providerTransactionRef: {
            provider,
            channel,
            providerTransactionRef: confirmedRef,
          },
        },
        include: {
          refundObligation: true,
        },
      });

      if (existingInbound) {
        // So sánh các thuộc tính bất biến của existingInbound
        const isAmountMatch = Number(existingInbound.amount) === amountNum;
        const isSessionMatch = existingInbound.proofId?.toString() === params.sessionId.toString();
        const isBinMatch = bankEvidenceKey(existingInbound.sourceBankBin) === bankEvidenceKey(params.sourceBankBin);
        const isAccountMatch = (existingInbound.sourceAccountHash || null) === (params.sourceAccountHash || null);

        if (!isAmountMatch || !isSessionMatch || !isBinMatch || !isAccountMatch) {
          throw new ConflictException(
            `Giao dịch xác nhận ${confirmedRef} đã tồn tại nhưng có dữ liệu mâu thuẫn (amount/session/bin/account)`,
          );
        }

        // Kiểm tra từng observation đối với existingInbound
        const pendingObsIds: bigint[] = [];
        for (const obs of observations) {
          if (obs.merged_into_inbound_id) {
            if (obs.merged_into_inbound_id.toString() !== existingInbound.id.toString()) {
              throw new ConflictException(
                `Quan sát #${obs.id} đã được ghép vào giao dịch khác (#${obs.merged_into_inbound_id}), không thể đổi liên kết`,
              );
            }
            // Đã liên kết đúng vào existingInbound
          } else {
            // Chưa được liên kết -> Cho phép bổ sung vào existingInbound
            pendingObsIds.push(obs.id);
          }
        }

        if (pendingObsIds.length > 0) {
          // Bổ sung các observation chưa liên kết vào existingInbound
          await tx.customerBankInboundTransaction.updateMany({
            where: { id: { in: pendingObsIds } },
            data: {
              mergedIntoInboundId: existingInbound.id,
              matchDecision: 'MERGED_INTO_CONFIRMED',
              reconciliationFlag: `RECONCILED_MERGED_INTO_${confirmedRef}`.slice(0, 64),
            },
          });
        }

        const totalLinked = await tx.customerBankInboundTransaction.count({
          where: { mergedIntoInboundId: existingInbound.id },
        });

        return {
          idempotent: pendingObsIds.length === 0,
          confirmedInbound: existingInbound,
          obligation: existingInbound.refundObligation,
          mergedObservationsCount: totalLinked,
          shouldActivate: false,
          matchDecision: existingInbound.matchDecision,
        };
      }

      // 5. NẾU GIAO DỊCH CHƯA TỒN TẠI: Kiểm tra tất cả observation phải chưa từng được ghép
      for (const obs of observations) {
        if (obs.merged_into_inbound_id !== null || obs.match_decision === 'MERGED_INTO_CONFIRMED') {
          throw new ConflictException(
            `Quan sát #${obs.id} đã được ghép vào giao dịch #${obs.merged_into_inbound_id || 'UNKNOWN'}, không thể ghép lại`,
          );
        }
      }

      // 6. ĐÁNH GIÁ ĐIỀU KIỆN KÍCH HOẠT THEO CHUẨN LUỒNG NHẬN TIỀN
      const isSessionActive = lockedSession.session_status === 'ACTIVE';
      const isSessionUnused = lockedSession.used_at === null;
      const isSessionUnexpired =
        new Date(lockedSession.expires_at).getTime() > receivedAt.getTime() &&
        new Date(lockedSession.expires_at).getTime() > Date.now();
      const isLate = !isSessionUnexpired;

      const isExactPolicyAmount = amountNum === 2000;
      const isAccountUnverified = lockedAccount.verification_status !== 'VERIFIED';

      const isBinMatched = bankBinsMatch(params.sourceBankBin, lockedSession.bank_bin);
      const isAccountMatched = Boolean(
        params.sourceAccountHash && params.sourceAccountHash === lockedSession.account_number_hash,
      );
      const hasSufficientEvidence = Boolean(normalizeBankBin(params.sourceBankBin) && params.sourceAccountHash);

      let matchDecision = 'PENDING';
      let reconciliationFlag: string | null = 'RECONCILED_CONFIRMED';

      if (!hasSufficientEvidence) {
        matchDecision = 'INSUFFICIENT_DATA';
      } else if (!isBinMatched) {
        matchDecision = 'MISMATCH_BIN';
      } else if (!isAccountMatched) {
        matchDecision = 'MISMATCH_ACCOUNT';
      } else if (!isExactPolicyAmount) {
        matchDecision = 'INVALID_AMOUNT';
      } else {
        matchDecision = 'MATCHED';
      }

      if (isLate) {
        reconciliationFlag = 'FLAGGED_LATE_PAYMENT';
      } else if (!isExactPolicyAmount) {
        reconciliationFlag = 'FLAGGED_INVALID_AMOUNT';
      }

      // Chỉ kích hoạt khi thỏa mãn 100% điều kiện chuẩn!
      const shouldActivate =
        matchDecision === 'MATCHED' &&
        isExactPolicyAmount &&
        !isLate &&
        isSessionActive &&
        isSessionUnused &&
        isAccountUnverified;

      // 7. TẠO GIAO DỊCH THỰC NHẬN DUY NHẤT (confirmed receipt)
      const confirmedInbound = await tx.customerBankInboundTransaction.create({
        data: {
          proofId: lockedSession.id,
          provider,
          channel,
          providerTransactionRef: confirmedRef,
          amount: params.amount,
          receivedAt,
          isLatePayment: isLate,
          sourceBankBin: params.sourceBankBin,
          sourceAccountMasked: params.sourceAccountMasked,
          sourceAccountHash: params.sourceAccountHash,
          sourceAccountEncrypted: params.sourceAccountEncrypted,
          sourceAccountName: params.sourceAccountName,
          hasSufficientEvidence,
          sessionMatchStatus: 'MATCHED_SESSION',
          matchDecision,
          rawPayloadChecksum: params.rawPayloadChecksum,
          reconciliationFlag,
        },
      });

      // 8. CẬP NHẬT CÁC OBSERVATION ĐÃ CHỌN VỚI FK mergedIntoInboundId
      await tx.customerBankInboundTransaction.updateMany({
        where: {
          id: { in: params.observationIds },
        },
        data: {
          mergedIntoInboundId: confirmedInbound.id,
          matchDecision: 'MERGED_INTO_CONFIRMED',
          reconciliationFlag: `RECONCILED_MERGED_INTO_${confirmedRef}`.slice(0, 64),
        },
      });

      // 9. TẠO DUY NHẤT 1 NGHĨA VỤ HOÀN TRẢ (1:1 với confirmed receipt)
      const initialRefundStatus = hasSufficientEvidence ? 'PENDING_REFUND' : 'PENDING_MANUAL_REFUND';
      const obligation = await tx.customerBankRefundObligation.create({
        data: {
          inboundTransactionId: confirmedInbound.id,
          refundAmount: params.amount,
          refundStatus: initialRefundStatus,
          targetBankBin: normalizeBankBin(params.sourceBankBin),
          targetAccountMasked: params.sourceAccountMasked,
          targetAccountHash: params.sourceAccountHash,
          targetAccountEncrypted: params.sourceAccountEncrypted,
          targetAccountName: params.sourceAccountName,
          refundPayoutReference: `REF_PAYOS_${confirmedRef}_${Date.now()}`.slice(0, 64),
        },
      });

      // 10. CẬP NHẬT TRẠNG THÁI PHIÊN VÀ TÀI KHOẢN THEO CHUẨN CAS
      if (shouldActivate) {
        // CAS: Consume session and mark VERIFIED
        const affectedProofs = await tx.$executeRaw`
          UPDATE customer_bank_verification_proofs
          SET session_status = 'CONSUMED',
              verification_status = 'VERIFIED',
              status = 'SUCCESS',
              verified_at = NOW(),
              verified_by_transaction_id = ${confirmedInbound.id},
              used_at = NOW(),
              updated_at = NOW()
          WHERE id = ${lockedSession.id}
            AND session_status = 'ACTIVE'
            AND used_at IS NULL
        `;
        if (affectedProofs !== 1) {
          throw new ConflictException('Xung đột đồng thời: Phiên xác minh đã được tiêu thụ bởi giao dịch khác');
        }

        // Kích hoạt tài khoản ngân hàng
        await tx.$executeRaw`
          UPDATE customer_bank_accounts
          SET verification_status = 'VERIFIED',
              updated_at = NOW()
          WHERE id = ${lockedAccount.id} AND customer_id = ${lockedAccount.customer_id}
        `;
      } else {
        // Không đủ điều kiện kích hoạt -> Giữ tài khoản PENDING, ghi nhận lý do vào session nếu chưa VERIFIED
        const sessionUpdateData: any = { updatedAt: new Date() };
        if (matchDecision === 'INSUFFICIENT_DATA') {
          sessionUpdateData.verificationStatus = 'PENDING_SOURCE_EVIDENCE';
        } else if (matchDecision === 'MISMATCH_BIN' || matchDecision === 'MISMATCH_ACCOUNT') {
          sessionUpdateData.verificationStatus = 'FAILED_MISMATCH';
          sessionUpdateData.rejectionReason = `Giao dịch đối soát không khớp thông tin tài khoản đăng ký (${matchDecision})`;
        } else if (matchDecision === 'INVALID_AMOUNT') {
          sessionUpdateData.rejectionReason = `Số tiền chuyển khoản (${params.amount}đ) không đúng chính sách 2.000đ`;
        } else if (isLate) {
          sessionUpdateData.rejectionReason = 'Giao dịch đối soát nhận sau khi phiên xác minh đã hết hạn';
        }

        await tx.customerBankVerificationProof.updateMany({
          where: {
            id: lockedSession.id,
            verificationStatus: { not: 'VERIFIED' },
          },
          data: sessionUpdateData,
        });
      }

      const totalLinked = await tx.customerBankInboundTransaction.count({
        where: { mergedIntoInboundId: confirmedInbound.id },
      });

      return {
        idempotent: false,
        confirmedInbound,
        obligation,
        mergedObservationsCount: totalLinked,
        shouldActivate,
        matchDecision,
      };
    });
  }

  async recordInboundTransactionAndObligationAtomicTx(params: {
    proofId?: bigint | null;
    provider: string;
    channel: string;
    providerTransactionRef: string;
    amount: number | string;
    receivedAt: Date;
    sourceBankBin?: string | null;
    sourceAccountMasked?: string | null;
    sourceAccountHash?: string | null;
    sourceAccountEncrypted?: string | null;
    sourceAccountName?: string | null;
    sourceAccountNumber?: string | null;
    hasSufficientEvidence: boolean;
    rawPayloadChecksum?: string | null;
    reconciliationFlag?: string | null;
    refundPayoutReference: string;
  }) {
    const amountNum = Number(params.amount);

    return this.prisma.$transaction(async (tx) => {
      let isLate = false;
      let sessionMatchStatus = params.proofId ? 'MATCHED_SESSION' : 'UNMATCHED_NO_SESSION';
      let matchDecision = 'PENDING';
      let reconciliationFlag = params.reconciliationFlag || null;
      let shouldActivate = false;

      let lockedSession: any = null;
      let lockedAccount: any = null;

      // 1. If proofId is attached, lock account and session in strict uniform hierarchy (account -> proof)
      if (params.proofId) {
        // Read proof metadata first without row lock to obtain customerId & accountId
        const proofMeta = await tx.customerBankVerificationProof.findUnique({
          where: { id: params.proofId },
          select: { accountId: true, customerId: true },
        });

        if (proofMeta) {
          // Lock customer bank account row exclusively FIRST (consistent lock hierarchy: account -> proof)
          const [acc] = await tx.$queryRaw<Array<{
            id: bigint;
            customer_id: bigint;
            bank_bin: string;
            account_number_hash: string;
            verification_status: string;
            account_number_encrypted?: string | null;
          }>>`
            SELECT id, customer_id, bank_bin, account_number_hash, verification_status, account_number_encrypted
            FROM customer_bank_accounts
            WHERE id = ${proofMeta.accountId} AND customer_id = ${proofMeta.customerId}
            FOR UPDATE
          `;
          lockedAccount = acc;

          // Lock session row exclusively SECOND
          const [sess] = await tx.$queryRaw<Array<{
            id: bigint;
            customer_id: bigint;
            account_id: bigint;
            bank_bin: string;
            account_number_hash: string;
            session_status: string;
            verification_status: string;
            expires_at: Date;
            used_at: Date | null;
          }>>`
            SELECT id, customer_id, account_id, bank_bin, account_number_hash,
                   session_status, verification_status, expires_at, used_at
            FROM customer_bank_verification_proofs
            WHERE id = ${params.proofId}
            FOR UPDATE
          `;
          lockedSession = sess;

          // In-transaction validation of all lifecycle invariants
          const isSessionActive = lockedSession.session_status === 'ACTIVE';
          const isSessionUnused = lockedSession.used_at === null;
          const expiresAtTime = new Date(lockedSession.expires_at).getTime();
          const receivedAtTime = params.receivedAt.getTime();
          // Allow on-time payment based on transaction timestamp with 5-minute grace period for network/bank latency
          const isSessionUnexpired = expiresAtTime + 5 * 60 * 1000 >= receivedAtTime;
          isLate = !isSessionUnexpired;

          const isExactPolicyAmount = amountNum === 2000;
          const isAccountUnverified = lockedAccount && lockedAccount.verification_status !== 'VERIFIED';

          const isBinMatched = params.sourceBankBin
            ? bankBinsMatch(params.sourceBankBin, lockedSession.bank_bin)
            : true; // Cho phép fallback theo orderCode duy nhất nếu ngân hàng phát hành (như TPBank) không truyền thông tin nguồn qua NAPAS
          let isAccountMatched = true;
          if (params.sourceAccountHash || params.sourceAccountNumber) {
            isAccountMatched = Boolean(
              params.sourceAccountHash && params.sourceAccountHash === lockedSession.account_number_hash,
            );

            // Point 4 Fix: Full account matching only. Masked counter account numbers (e.g. "******8989")
            // cannot serve as proof of ownership (suffix-only matching is strictly forbidden).
            if (!isAccountMatched && lockedAccount?.account_number_encrypted && params.sourceAccountNumber) {
              try {
                const plainAccount = CryptoVaultUtil.decryptAccountNumber(lockedAccount.account_number_encrypted);
                const cleanSource = params.sourceAccountNumber.trim();
                if (cleanSource === plainAccount) {
                  isAccountMatched = true;
                } else {
                  // Masked suffix (ending with 4 digits) is NOT proof of ownership
                  isAccountMatched = false;
                }
              } catch {
                // Ignore decryption failure in matching fallback
              }
            }
          }

          if (params.reconciliationFlag === 'FLAGGED_MISSING_PROVIDER_REF') {
            matchDecision = 'MISSING_TRANSACTION_REF';
            shouldActivate = false;
          } else if (!params.hasSufficientEvidence || !normalizeBankBin(params.sourceBankBin)) {
            matchDecision = 'INSUFFICIENT_DATA';
            shouldActivate = false;
          } else if (!isBinMatched) {
            matchDecision = 'MISMATCH_BIN';
          } else if (!isAccountMatched) {
            matchDecision = 'MISMATCH_ACCOUNT';
          } else if (!isExactPolicyAmount) {
            matchDecision = 'INVALID_AMOUNT';
          } else {
            matchDecision = 'MATCHED';
          }

          if (isLate) {
            reconciliationFlag = reconciliationFlag || 'FLAGGED_LATE_PAYMENT';
          } else if (!isExactPolicyAmount) {
            reconciliationFlag = reconciliationFlag || 'FLAGGED_INVALID_AMOUNT';
          }

          // Full criteria required for activating account and consuming session
          shouldActivate =
            matchDecision === 'MATCHED' &&
            isExactPolicyAmount &&
            !isLate &&
            isSessionActive &&
            isSessionUnused &&
            Boolean(isAccountUnverified);
        } else {
          sessionMatchStatus = 'UNMATCHED_NO_SESSION';
          if (params.reconciliationFlag === 'FLAGGED_MISSING_PROVIDER_REF') {
            matchDecision = 'MISSING_TRANSACTION_REF';
            reconciliationFlag = 'FLAGGED_MISSING_PROVIDER_REF';
          } else {
            matchDecision = 'UNMATCHED_SESSION';
            reconciliationFlag = params.reconciliationFlag || 'FLAGGED_UNMATCHED_SESSION';
          }
        }
      } else {
        if (params.reconciliationFlag === 'FLAGGED_MISSING_PROVIDER_REF') {
          matchDecision = 'MISSING_TRANSACTION_REF';
          reconciliationFlag = 'FLAGGED_MISSING_PROVIDER_REF';
        } else {
          matchDecision = 'UNMATCHED_SESSION';
          reconciliationFlag = params.reconciliationFlag || 'FLAGGED_UNMATCHED_SESSION';
        }
      }

      // 2. Insert Inbound Transaction (Sổ giao dịch thực nhận)
      const inbound = await tx.customerBankInboundTransaction.create({
        data: {
          proofId: params.proofId || null,
          provider: params.provider,
          channel: params.channel || 'DEFAULT',
          providerTransactionRef: params.providerTransactionRef,
          amount: params.amount,
          receivedAt: params.receivedAt,
          isLatePayment: isLate,
          sourceBankBin: params.sourceBankBin,
          sourceAccountMasked: params.sourceAccountMasked,
          sourceAccountHash: params.sourceAccountHash,
          sourceAccountEncrypted: params.sourceAccountEncrypted,
          sourceAccountName: params.sourceAccountName,
          hasSufficientEvidence: params.hasSufficientEvidence,
          sessionMatchStatus,
          matchDecision,
          rawPayloadChecksum: params.rawPayloadChecksum,
          reconciliationFlag,
        },
      });

      // 3. Insert Refund Obligation (Sổ nghĩa vụ hoàn trả - chỉ ghi nhận khi phân biệt được giao dịch thực nhận)
      // P2 Invariant Fix (custbank/unmatched-session-auto-refund-obligation):
      // Khi giao dịch không khớp phiên (UNMATCHED_SESSION) hoặc proofId null, tuyệt đối không tạo PENDING_REFUND
      // tự động payout. Luôn đặt PENDING_MANUAL_REFUND để kế toán đối soát thủ công.
      const isMissingRef = params.reconciliationFlag === 'FLAGGED_MISSING_PROVIDER_REF';
      const isUnmatchedOrNoProof = !params.proofId || matchDecision === 'UNMATCHED_SESSION';
      const hasDirectSourceEvidence = Boolean(normalizeBankBin(params.sourceBankBin) && (params.sourceAccountEncrypted || params.sourceAccountMasked));
      let obligation: any = null;
      if (!isMissingRef) {
        // Option 2 (Security-by-Design Fail-Closed): Nếu ngân hàng phát hành (như TPBank/NAPAS) cắt thông tin người gửi,
        // tài khoản khách vẫn được kích hoạt VERIFIED qua orderCode duy nhất trong 15 phút,
        // nhưng nghĩa vụ hoàn tiền 2.000đ được đặt là PENDING_MANUAL_REFUND để kế toán đối soát,
        // tuyệt đối KHÔNG tự động chi tiền (PENDING_REFUND) khi thiếu bằng chứng tài khoản nguồn trực tiếp.
        const initialRefundStatus =
          (params.hasSufficientEvidence && !isUnmatchedOrNoProof && hasDirectSourceEvidence)
            ? 'PENDING_REFUND'
            : 'PENDING_MANUAL_REFUND';
        obligation = await tx.customerBankRefundObligation.create({
          data: {
            inboundTransactionId: inbound.id,
            refundAmount: params.amount,
            refundStatus: initialRefundStatus,
            targetBankBin: normalizeBankBin(params.sourceBankBin),
            targetAccountMasked: params.sourceAccountMasked || (lockedAccount ? CryptoVaultUtil.maskAccountNumber(CryptoVaultUtil.decryptAccountNumber(lockedAccount.account_number_encrypted)) : null),
            targetAccountHash: params.sourceAccountHash || lockedSession?.account_number_hash,
            targetAccountEncrypted: params.sourceAccountEncrypted || lockedAccount?.account_number_encrypted,
            targetAccountName: params.sourceAccountName || lockedAccount?.account_name,
            refundPayoutReference: params.refundPayoutReference,
          },
        });
      }

      // 4. Update session and account status based on strict in-transaction checks
      if (lockedSession) {
        if (shouldActivate) {
          // Atomic CAS: Consume session and mark VERIFIED
          const affectedProofs = await tx.$executeRaw`
            UPDATE customer_bank_verification_proofs
            SET session_status = 'CONSUMED',
                verification_status = 'VERIFIED',
                status = 'SUCCESS',
                verified_at = NOW(),
                verified_by_transaction_id = ${inbound.id},
                used_at = NOW(),
                updated_at = NOW()
            WHERE id = ${lockedSession.id}
              AND session_status = 'ACTIVE'
              AND used_at IS NULL
          `;
          if (affectedProofs !== 1) {
            throw new ConflictException(
              'Xung đột đồng thời: Phiên xác minh đã được tiêu thụ bởi giao dịch khác',
            );
          }

          // Atomic activate bank account & promote pending refund obligations
          await tx.$executeRaw`
            UPDATE customer_bank_accounts
            SET verification_status = 'VERIFIED',
                updated_at = NOW()
            WHERE id = ${lockedAccount.id} AND customer_id = ${lockedAccount.customer_id}
          `;
          await this.promoteVerifiedBankSideEffectsInTx(tx, lockedAccount.customer_id, lockedAccount.id);
        } else {
          // Session is NOT activated or consumed. Update verification status if not already VERIFIED
          const sessionUpdateData: any = { updatedAt: new Date() };

          if (matchDecision === 'INSUFFICIENT_DATA') {
            sessionUpdateData.verificationStatus = 'PENDING_SOURCE_EVIDENCE';
          } else if (matchDecision === 'MISMATCH_BIN' || matchDecision === 'MISMATCH_ACCOUNT') {
            sessionUpdateData.verificationStatus = 'FAILED_MISMATCH';
            sessionUpdateData.rejectionReason = `Giao dịch không khớp thông tin tài khoản đăng ký (${matchDecision})`;
          } else if (matchDecision === 'INVALID_AMOUNT') {
            sessionUpdateData.rejectionReason = `Số tiền chuyển khoản (${params.amount}đ) không đúng chính sách 2.000đ`;
          } else if (isLate) {
            sessionUpdateData.rejectionReason = 'Giao dịch nhận sau khi phiên xác minh đã hết hạn';
          }

          await tx.customerBankVerificationProof.updateMany({
            where: {
              id: lockedSession.id,
              verificationStatus: { not: 'VERIFIED' },
            },
            data: sessionUpdateData,
          });
        }
      }

      return { inbound, obligation, shouldActivate, matchDecision };
    });
  }

  async findPendingRefundObligations(limit = 20, minAgeHours?: number) {
    const rawHours = minAgeHours !== undefined ? minAgeHours : Number(process.env.CUSTOMER_REFUND_COOLING_OFF_HOURS || 12);
    const coolingOffHours = Number.isFinite(rawHours) && rawHours >= 0 ? rawHours : 12;
    const cutoff = new Date(Date.now() - coolingOffHours * 60 * 60 * 1000);

    return this.prisma.customerBankRefundObligation.findMany({
      where: {
        refundStatus: 'PENDING_REFUND',
        activePayoutAttemptId: null,
        createdAt: { lte: cutoff },
        inboundTransaction: {
          OR: [
            { reconciliationFlag: null },
            { NOT: { reconciliationFlag: { startsWith: 'FLAGGED_CONFLICTING_' } } },
          ]
        },
      },
      take: limit,
      orderBy: { createdAt: 'asc' },
      include: {
        inboundTransaction: {
          include: {
            proof: {
              select: {
                customerId: true,
                accountId: true,
              },
            },
          },
        },
      },
    });
  }

  async findPendingReconciliationAttempts(limit = 20) {
    const now = new Date();
    return this.prisma.customerBankRefundPayoutAttempt.findMany({
      where: {
        status: { in: ['PREPARING', 'SUBMITTED', 'PENDING_RECONCILIATION', 'PROCESSING'] },
        OR: [
          { nextReconcileAt: null },
          { nextReconcileAt: { lte: now } },
        ],
      },
      take: limit,
      orderBy: [
        { nextReconcileAt: 'asc' },
        { createdAt: 'asc' },
      ],
      include: {
        obligation: true,
      },
    });
  }

  async updateAttemptReconcileBackoff(attemptId: bigint, backoffMs: number, reason?: string) {
    const nextReconcileAt = new Date(Date.now() + backoffMs);
    return this.prisma.customerBankRefundPayoutAttempt.update({
      where: { id: attemptId },
      data: {
        nextReconcileAt,
        reconcileAttempts: { increment: 1 },
        failureReason: reason ? reason.slice(0, 255) : undefined,
      },
    });
  }

  async moveObligationToManualRefund(obligationId: bigint, reason: string) {
    return this.prisma.customerBankRefundObligation.update({
      where: { id: obligationId },
      data: {
        refundStatus: 'PENDING_MANUAL_REFUND',
        failureReason: reason,
        updatedAt: new Date(),
      },
    });
  }

  async createPayoutAttemptAndLockObligationTx(obligationId: bigint, payoutProvider = 'PAYOS') {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock obligation row
      const [obligation] = await tx.$queryRaw<Array<{
        id: bigint;
        refund_status: string;
        refund_amount: string;
        target_bank_bin: string | null;
        target_account_masked: string | null;
        target_account_encrypted: string | null;
        target_account_name: string | null;
        active_payout_attempt_id: bigint | null;
      }>>`
        SELECT id, refund_status, refund_amount, target_bank_bin, target_account_masked,
               target_account_encrypted, target_account_name, active_payout_attempt_id
        FROM customer_bank_refund_obligations
        WHERE id = ${obligationId}
        FOR UPDATE
      `;
      if (!obligation) {
        throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
      }

      const binding = await tx.customerBankRefundObligation.findUnique({
        where: { id: obligationId }, include: { inboundTransaction: true },
      });
      if (binding?.inboundTransaction.reconciliationFlag?.startsWith('FLAGGED_CONFLICTING_')) {
        throw new ConflictException('Khoản nhận đang có xung đột, cần đối soát thủ công');
      }

      if (obligation.refund_status !== 'PENDING_REFUND' && obligation.refund_status !== 'PROCESSING_REFUND') {
        throw new ConflictException(`Nghĩa vụ hoàn tiền ở trạng thái ${obligation.refund_status}, không thể chi trả.`);
      }

      // Check if there is an existing in-flight attempt (reclaim stale PREPARING > 5 minutes)
      if (obligation.active_payout_attempt_id) {
        const activeAttempt = await tx.customerBankRefundPayoutAttempt.findUnique({
          where: { id: BigInt(obligation.active_payout_attempt_id) },
        });
        const isStalePreparing =
          activeAttempt &&
          activeAttempt.status === 'PREPARING' &&
          Date.now() - new Date(activeAttempt.createdAt).getTime() > 5 * 60 * 1000;
        if (isStalePreparing) {
          await tx.customerBankRefundPayoutAttempt.update({
            where: { id: activeAttempt.id },
            data: { status: 'FAILED', failureReason: 'STALE_PREPARING_RECLAIMED', reconciledAt: new Date() },
          });
          await tx.customerBankRefundObligation.update({
            where: { id: obligationId },
            data: { activePayoutAttemptId: null, refundStatus: 'PENDING_REFUND', updatedAt: new Date() },
          });
        } else {
          throw new ConflictException('Đang có một đợt chi trả payout đang xử lý cho nghĩa vụ này (chờ đối soát)');
        }
      }

      // 2. Count existing attempts to determine next attempt number
      const count = await tx.customerBankRefundPayoutAttempt.count({
        where: { obligationId },
      });
      const attemptNumber = count + 1;
      const payoutReference = `REF_OBL_${obligation.id}_ATT_${attemptNumber}_${Date.now()}`.slice(0, 64);

      // 3. Create payout attempt in PREPARING status
      const attempt = await tx.customerBankRefundPayoutAttempt.create({
        data: {
          obligationId,
          attemptNumber,
          payoutProvider,
          payoutReference,
          status: 'PREPARING',
        },
      });

      // 4. Update obligation to point to this active attempt
      await tx.customerBankRefundObligation.update({
        where: { id: obligationId },
        data: {
          activePayoutAttemptId: attempt.id,
          refundStatus: 'PROCESSING_REFUND',
          updatedAt: new Date(),
        },
      });

      return { obligation, attempt };
    });
  }

  async authorizeRefundDispatchTx(obligationId: bigint, attemptId: bigint): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customer_bank_refund_obligations
        WHERE id = ${obligationId} FOR UPDATE`;
      const obligation = await tx.customerBankRefundObligation.findUnique({
        where: { id: obligationId }, include: { inboundTransaction: true },
      });
      const attempt = await tx.customerBankRefundPayoutAttempt.findUnique({ where: { id: attemptId } });
      if (!obligation || obligation.activePayoutAttemptId !== attemptId ||
        attempt?.obligationId !== obligationId || attempt.status !== 'PREPARING') return false;
      if (obligation.inboundTransaction.reconciliationFlag?.startsWith('FLAGGED_CONFLICTING_') ||
        obligation.refundStatus !== 'PROCESSING_REFUND') {
        await tx.customerBankRefundPayoutAttempt.update({
          where: { id: attemptId },
          data: { status: 'FAILED', failureReason: 'CONFLICT_BEFORE_DISPATCH' }
        });
        await tx.customerBankRefundObligation.update({
          where: { id: obligationId },
          data: {
            refundStatus: 'PENDING_MANUAL_REFUND', activePayoutAttemptId: null,
            failureReason: 'CONFLICT_BEFORE_DISPATCH'
          }
        });
        return false;
      }
      // Dispatch authorization is the linearization point. After this commit, outcome
      // may be unknown; preserve this attempt for reconciliation, never issue a replacement.
      await tx.customerBankRefundPayoutAttempt.update({ where: { id: attemptId }, data: { status: 'SUBMITTED' } });
      return true;
    });
  }

  async resetTransientPreDispatchAttemptTx(obligationId: bigint, attemptId: bigint, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customer_bank_refund_obligations WHERE id = ${obligationId} FOR UPDATE`;
      const obl = await tx.customerBankRefundObligation.findUnique({ where: { id: obligationId } });
      if (!obl || obl.refundStatus === 'REFUNDED' || obl.activePayoutAttemptId !== attemptId) {
        return;
      }
      await tx.customerBankRefundObligation.update({
        where: { id: obligationId },
        data: {
          refundStatus: 'PENDING_REFUND',
          activePayoutAttemptId: null,
          failureReason: `Tạm hoãn chờ thử lại (${reason})`.slice(0, 500),
          updatedAt: new Date(),
        },
      });
      await tx.customerBankRefundPayoutAttempt.deleteMany({
        where: {
          id: attemptId,
          status: { in: ['PREPARING', 'SUBMITTED'] },
        },
      });
    });
  }

  async finalizePayoutAttemptTx(params: {
    obligationId: bigint;
    attemptId: bigint;
    status: 'SUCCESS' | 'FAILED' | 'PENDING_RECONCILIATION';
    providerPayoutId?: string;
    responseCode?: string;
    failureReason?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Lock obligation row
      const [obligation] = await tx.$queryRaw<Array<{
        id: bigint;
        refund_status: string;
        refund_amount: string;
        active_payout_attempt_id: bigint | null;
      }>>`
        SELECT id, refund_status, refund_amount, active_payout_attempt_id
        FROM customer_bank_refund_obligations
        WHERE id = ${params.obligationId}
        FOR UPDATE
      `;
      if (!obligation) {
        throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
      }

      // 2. Lock attempt row
      const [attempt] = await tx.$queryRaw<Array<{
        id: bigint;
        obligation_id: bigint;
        attempt_number: number;
        status: string;
      }>>`
        SELECT id, obligation_id, attempt_number, status
        FROM customer_bank_refund_payout_attempts
        WHERE id = ${params.attemptId}
        FOR UPDATE
      `;
      if (!attempt) {
        throw new NotFoundException('Không tìm thấy lượt chi trả payout');
      }

      // 3. Verify attempt belongs to obligation
      if (attempt.obligation_id.toString() !== obligation.id.toString()) {
        throw new BadRequestException('Lượt chi trả không thuộc về nghĩa vụ hoàn tiền này');
      }

      // 4. Anti-reversal & terminal state protection:
      // a) Kiểm tra trạng thái kết thúc của chính attempt:
      const isAttemptTerminal = attempt.status === 'SUCCESS' || attempt.status === 'FAILED';
      if (isAttemptTerminal) {
        if (params.status === attempt.status) {
          // Idempotent duplicate callback matching current terminal status
          return { success: true, idempotent: true };
        }
        throw new ConflictException(
          `Lượt chi trả #${attempt.id} đã ở trạng thái kết thúc (${attempt.status}), không thể ghi đè sang ${params.status}`,
        );
      }

      // b) Kiểm tra trạng thái kết thúc của obligation: Không bao giờ đảo ngược REFUNDED
      if (obligation.refund_status === 'REFUNDED') {
        if (params.status === 'SUCCESS') {
          return { success: true, idempotent: true };
        }
        throw new ConflictException('Không thể đảo ngược trạng thái nghĩa vụ hoàn tiền đã hoàn thành (REFUNDED)');
      }

      // c) Với chuyển trạng thái đang hoạt động: bắt buộc active pointer khớp chính xác!
      // Nếu active pointer là null (hoặc trỏ tới attempt khác), từ chối cập nhật!
      if (
        !obligation.active_payout_attempt_id ||
        obligation.active_payout_attempt_id.toString() !== attempt.id.toString()
      ) {
        throw new ConflictException(
          `Lượt chi trả #${attempt.id} không phải là lượt chi trả đang hoạt động của nghĩa vụ (active pointer: ${obligation.active_payout_attempt_id || 'null'})`,
        );
      }

      // 5. Update attempt
      await tx.customerBankRefundPayoutAttempt.update({
        where: { id: params.attemptId },
        data: {
          status: params.status,
          providerPayoutId: params.providerPayoutId,
          responseCode: params.responseCode,
          failureReason: params.failureReason,
          reconciledAt: params.status !== 'PENDING_RECONCILIATION' ? new Date() : null,
        },
      });

      // 6. Update obligation
      const obligationUpdate: any = {
        updatedAt: new Date(),
      };

      if (params.status === 'SUCCESS') {
        obligationUpdate.refundStatus = 'REFUNDED';
        obligationUpdate.refundedAt = new Date();
        obligationUpdate.activePayoutAttemptId = null;
        obligationUpdate.failureReason = null;
      } else if (params.status === 'FAILED') {
        if (attempt.attempt_number < 3) {
          obligationUpdate.refundStatus = 'PENDING_REFUND';
          obligationUpdate.failureReason = params.failureReason || 'Chi trả thất bại, chờ thử lại';
          obligationUpdate.activePayoutAttemptId = null;
        } else {
          obligationUpdate.refundStatus = 'PENDING_MANUAL_REFUND';
          obligationUpdate.failureReason = `Vượt quá số lần thử lại tối đa (3 lần): ${params.failureReason || 'Lỗi PayOS'}`;
          obligationUpdate.activePayoutAttemptId = null;
        }
      } else if (params.status === 'PENDING_RECONCILIATION') {
        obligationUpdate.refundStatus = 'PROCESSING_REFUND';
        obligationUpdate.activePayoutAttemptId = attempt.id;
      }

      await tx.customerBankRefundObligation.update({
        where: { id: params.obligationId },
        data: obligationUpdate,
      });

      return { success: true, idempotent: false };
    });
  }

  async isStoreVerificationTransaction(orderCodeOrRef: string): Promise<boolean> {
    if (!orderCodeOrRef) return false;
    try {
      const tx = await (this.prisma as any).bankAccountVerificationTransaction.findFirst({
        where: {
          OR: [
            { providerTransactionId: orderCodeOrRef },
            { referenceCode: orderCodeOrRef },
          ],
        },
        select: { id: true },
      });
      return !!tx;
    } catch {
      return false;
    }
  }

  async getCustomerCashflowData(
    userId: bigint,
    dateRange: CashflowDateRange = {},
    groupBy: CashflowGroupBy = 'month',
  ) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;
    const n = (v: unknown) => Number(v || 0);

    if (!customerId) {
      return {
        purchases: { subtotalAmount: 0, shippingFee: 0, discountAmount: 0, paidTotal: 0 },
        paymentMethods: { codAmount: 0, payosAmount: 0 },
        unpaid: { unpaidOrdersCount: 0, unpaidOrdersAmount: 0 },
        rentalFeesByCustomer: 0,
        deposits: { collectedAmount: 0, heldAmount: 0, refundReservedAmount: 0, refundedAmount: 0, deductedAmount: 0, deductionDetails: [] },
        orderRefunds: { totalAmount: 0, pendingVerificationAmount: 0, processingAmount: 0, settledAmount: 0, failedAmount: 0 },
        bankVerification: { attemptsCount: 0, sentAmount: 0, refundedAmount: 0, pendingRefundAmount: 0 },
        totalReceivedBack: 0,
        timeline: [],
        byStore: [],
      };
    }

    const rangeFilter = (col: string) => {
      const c = Prisma.raw(col);
      return Prisma.sql`
        ${dateRange.fromDate ? Prisma.sql`AND ${c} >= ${dateRange.fromDate}` : Prisma.empty}
        ${dateRange.toDateExclusive ? Prisma.sql`AND ${c} < ${dateRange.toDateExclusive}` : Prisma.empty}
      `;
    };
    const orderPeriod = buildCashflowPeriodSql('o.order_date', groupBy);

    const [
      purchaseRows,
      unpaidRows,
      rentalFeeRows,
      depositSnapshotRows,
      depositRefundPeriodRows,
      deductionRows,
      orderRefundRows,
      bankVerifyInboundRows,
      bankVerifyRefundRows,
      timelineRows,
      byStoreRows,
    ] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(o.subtotal_amount) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS subtotal_amount,
          COALESCE(SUM(o.shipping_fee) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS shipping_fee,
          COALESCE(SUM(o.discount_amount) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS discount_amount,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS paid_total,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID' AND o.payment_method = 'COD'), 0)::numeric AS cod_amount,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID' AND o.payment_method <> 'COD'), 0)::numeric AS payos_amount
        FROM orders o
        WHERE o.customer_id = ${customerId} ${rangeFilter('o.order_date')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COUNT(*)::int AS unpaid_count,
          COALESCE(SUM(o.total_amount), 0)::numeric AS unpaid_amount
        FROM orders o
        WHERE o.customer_id = ${customerId}
          AND o.payment_status = 'UNPAID'
          AND o.order_status NOT IN ('CANCELLED', 'REJECTED')
      `),
      // Only count rental fees actually paid by CUSTOMER (exclude STORE_RENT_CUSTOMER_DEPOSIT where payer_store_id IS NOT NULL)
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(bcl.amount), 0)::numeric AS rental_fees_by_customer
        FROM billing_charge_lines bcl
        INNER JOIN billing_charges bc ON bc.charge_id = bcl.charge_id
        INNER JOIN billing_payment_receipts bpr ON bpr.charge_id = bc.charge_id
        INNER JOIN button_rentals br ON br.rental_id = bc.target_id
        WHERE br.customer_id = ${customerId}
          AND bc.target_type = 'RENTAL'
          AND bc.payer_store_id IS NULL
          AND bpr.classification = 'SETTLEMENT_RECEIPT'
          AND bcl.line_type = 'RENT'
          ${rangeFilter('bpr.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(rd.collected_amount), 0)::numeric AS collected_amount,
          COALESCE(SUM(rd.held_amount), 0)::numeric AS held_amount,
          COALESCE(SUM(rd.refund_reserved_amount), 0)::numeric AS refund_reserved_amount,
          COALESCE(SUM(rd.refunded_amount), 0)::numeric AS refunded_amount,
          COALESCE(SUM(rd.deducted_amount), 0)::numeric AS deducted_amount
        FROM rental_deposits rd
        INNER JOIN button_rentals br ON br.rental_id = rd.rental_id
        WHERE br.customer_id = ${customerId}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT COALESCE(SUM(dr.amount), 0)::numeric AS refunded_in_period
        FROM deposit_refunds dr
        WHERE dr.customer_id = ${customerId}
          AND dr.status = 'REFUNDED'
          ${rangeFilter('dr.refunded_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT br.rental_code, dr.deduction_amount::numeric, COALESCE(wt.admin_note, wt.inspection_note, dr.rejection_reason, 'Khấu trừ tiền cọc') AS reason
        FROM deposit_refunds dr
        INNER JOIN button_rentals br ON br.rental_id = dr.rental_id
        LEFT JOIN warranty_tickets wt ON wt.ticket_id = dr.warranty_ticket_id
        WHERE dr.customer_id = ${customerId} AND dr.deduction_amount > 0
        ORDER BY dr.created_at DESC LIMIT 20
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(pro.refund_amount), 0)::numeric AS total_amount,
          COALESCE(SUM(pro.refund_amount) FILTER (WHERE pro.status = 'PENDING_RECIPIENT_VERIFICATION'), 0)::numeric AS pending_verification_amount,
          COALESCE(SUM(pro.refund_amount) FILTER (WHERE pro.status IN ('READY_FOR_PAYOUT', 'PROCESSING_PAYOUT', 'PENDING_RECONCILIATION')), 0)::numeric AS processing_amount,
          COALESCE(SUM(pro.refund_amount) FILTER (WHERE pro.status = 'SETTLED' ${rangeFilter('pro.refunded_at')}), 0)::numeric AS settled_amount,
          COALESCE(SUM(pro.refund_amount) FILTER (WHERE pro.status IN ('FAILED', 'CANCELLED')), 0)::numeric AS failed_amount
        FROM payment_refund_obligations pro
        INNER JOIN orders o ON o.order_id = pro.order_id
        WHERE o.customer_id = ${customerId}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COUNT(DISTINCT cbit.id)::int AS attempts_count,
          COALESCE(SUM(cbit.amount), 0)::numeric AS sent_amount
        FROM customer_bank_verification_proofs cbvp
        INNER JOIN customer_bank_inbound_transactions cbit ON cbit.proof_id = cbvp.id
        WHERE cbvp.customer_id = ${customerId}
          AND cbit.merged_into_inbound_id IS NULL
          AND cbit.match_decision <> 'MERGED_INTO_CONFIRMED'
          ${rangeFilter('cbit.received_at')}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT
          COALESCE(SUM(cbro.refund_amount) FILTER (WHERE cbro.refund_status = 'REFUNDED' ${rangeFilter('cbro.refunded_at')}), 0)::numeric AS refunded_amount,
          COALESCE(SUM(cbro.refund_amount) FILTER (WHERE cbro.refund_status IN ('PENDING_REFUND', 'PROCESSING_REFUND', 'PENDING_RECONCILIATION', 'PENDING_MANUAL_REFUND')), 0)::numeric AS pending_refund_amount
        FROM customer_bank_verification_proofs cbvp
        INNER JOIN customer_bank_inbound_transactions cbit ON cbit.proof_id = cbvp.id
        INNER JOIN customer_bank_refund_obligations cbro ON cbro.inbound_transaction_id = cbit.id
        WHERE cbvp.customer_id = ${customerId}
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT ${orderPeriod} AS period,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS paid_total,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID' AND o.payment_method = 'COD'), 0)::numeric AS cod_amount,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID' AND o.payment_method <> 'COD'), 0)::numeric AS payos_amount
        FROM orders o
        WHERE o.customer_id = ${customerId} ${rangeFilter('o.order_date')}
        GROUP BY 1 ORDER BY 1 ASC
      `),
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT s.store_id::text, s.name AS store_name,
          COUNT(*)::int AS orders_count,
          COALESCE(SUM(o.total_amount) FILTER (WHERE o.payment_status = 'PAID'), 0)::numeric AS paid_total
        FROM orders o
        INNER JOIN store s ON s.store_id = o.store_id
        WHERE o.customer_id = ${customerId} ${rangeFilter('o.order_date')}
        GROUP BY s.store_id, s.name
        ORDER BY paid_total DESC LIMIT 10
      `),
    ]);

    const p = purchaseRows[0] || {};
    const u = unpaidRows[0] || {};
    const dep = depositSnapshotRows[0] || {};
    const oref = orderRefundRows[0] || {};
    const bvin = bankVerifyInboundRows[0] || {};
    const bvref = bankVerifyRefundRows[0] || {};

    const depositRefundedLifetime = n(dep.refunded_amount);
    const depositRefundedInPeriod = n(depositRefundPeriodRows[0]?.refunded_in_period);
    const orderRefundSettled = n(oref.settled_amount);
    const bankVerifyRefunded = n(bvref.refunded_amount);

    return {
      purchases: {
        subtotalAmount: n(p.subtotal_amount),
        shippingFee: n(p.shipping_fee),
        discountAmount: n(p.discount_amount),
        paidTotal: n(p.paid_total),
      },
      paymentMethods: {
        codAmount: n(p.cod_amount),
        payosAmount: n(p.payos_amount),
      },
      unpaid: {
        unpaidOrdersCount: n(u.unpaid_count),
        unpaidOrdersAmount: n(u.unpaid_amount),
      },
      rentalFeesByCustomer: n(rentalFeeRows[0]?.rental_fees_by_customer),
      deposits: {
        collectedAmount: n(dep.collected_amount),
        heldAmount: n(dep.held_amount),
        refundReservedAmount: n(dep.refund_reserved_amount),
        refundedAmount: depositRefundedLifetime,
        refundedInPeriodAmount: depositRefundedInPeriod,
        deductedAmount: n(dep.deducted_amount),
        deductionDetails: deductionRows.map((d) => ({
          rentalCode: d.rental_code,
          deductedAmount: n(d.deduction_amount),
          reason: d.reason,
        })),
      },
      orderRefunds: {
        totalAmount: n(oref.total_amount),
        pendingVerificationAmount: n(oref.pending_verification_amount),
        processingAmount: n(oref.processing_amount),
        settledAmount: orderRefundSettled,
        failedAmount: n(oref.failed_amount),
      },
      bankVerification: {
        attemptsCount: n(bvin.attempts_count),
        sentAmount: n(bvin.sent_amount),
        refundedAmount: bankVerifyRefunded,
        pendingRefundAmount: n(bvref.pending_refund_amount),
      },
      totalReceivedBack: orderRefundSettled + depositRefundedInPeriod + bankVerifyRefunded,
      timeline: timelineRows.map((r) => ({
        period: r.period,
        paidTotal: n(r.paid_total),
        codAmount: n(r.cod_amount),
        payosAmount: n(r.payos_amount),
      })),
      byStore: byStoreRows.map((r) => ({
        storeId: r.store_id,
        storeName: r.store_name,
        ordersCount: n(r.orders_count),
        paidTotal: n(r.paid_total),
      })),
    };
  }

  async getCustomerCashflowTransactions(
    userId: bigint,
    dateRange: CashflowDateRange = {},
    options: { page?: number; pageSize?: number; type?: string; paymentMethod?: string } = {},
  ) {
    const profile = await this.getCustomerProfileByUserId(userId);
    const customerId = profile?.customerId;
    const page = Math.max(1, Number(options.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize) || 20));
    const offset = (page - 1) * pageSize;
    if (!customerId) return { items: [], total: 0, page, pageSize };

    const typeFilter = options.type?.trim().toUpperCase() || null;
    const methodFilter = options.paymentMethod?.trim().toUpperCase() || null;

    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRaw<any[]>(Prisma.sql`
        WITH unified AS (
          SELECT o.order_date AS tx_date, o.order_code AS ref_code, 'ORDER_PURCHASE' AS tx_type,
                 s.name AS store_name, o.payment_method, o.total_amount::numeric AS amount,
                 o.payment_status AS status, NULL::text AS masked_account, o.order_code AS origin_ref, o.order_id AS sort_id
          FROM orders o
          INNER JOIN store s ON s.store_id = o.store_id
          WHERE o.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND o.order_date >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND o.order_date < ${dateRange.toDateExclusive}` : Prisma.empty}
          UNION ALL
          SELECT dr.created_at AS tx_date, dr.refund_code AS ref_code, 'DEPOSIT_REFUND' AS tx_type,
                 NULL::text AS store_name, 'PAYOS_PAYOUT' AS payment_method, dr.amount::numeric AS amount,
                 dr.status, dr.recipient_account_number_masked AS masked_account, br.rental_code AS origin_ref, dr.refund_id AS sort_id
          FROM deposit_refunds dr
          INNER JOIN button_rentals br ON br.rental_id = dr.rental_id
          WHERE dr.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND dr.created_at >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND dr.created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
          UNION ALL
          SELECT pro.created_at AS tx_date, ('OREF-' || pro.obligation_id::text) AS ref_code, 'ORDER_REFUND' AS tx_type,
                 s.name AS store_name, 'PAYOS_PAYOUT' AS payment_method, pro.refund_amount::numeric AS amount,
                 pro.status, pro.target_account_masked AS masked_account, o.order_code AS origin_ref, pro.obligation_id AS sort_id
          FROM payment_refund_obligations pro
          INNER JOIN orders o ON o.order_id = pro.order_id
          INNER JOIN store s ON s.store_id = o.store_id
          WHERE o.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND pro.created_at >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND pro.created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
        )
        SELECT * FROM unified
        WHERE 1=1
          ${typeFilter ? Prisma.sql`AND tx_type = ${typeFilter}` : Prisma.empty}
          ${methodFilter ? Prisma.sql`AND payment_method = ${methodFilter}` : Prisma.empty}
        ORDER BY tx_date DESC, ref_code DESC, sort_id DESC
        LIMIT ${pageSize} OFFSET ${offset}
      `),
      this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`
        WITH unified AS (
          SELECT o.order_date AS tx_date, 'ORDER_PURCHASE' AS tx_type, o.payment_method
          FROM orders o WHERE o.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND o.order_date >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND o.order_date < ${dateRange.toDateExclusive}` : Prisma.empty}
          UNION ALL
          SELECT dr.created_at AS tx_date, 'DEPOSIT_REFUND' AS tx_type, 'PAYOS_PAYOUT' AS payment_method
          FROM deposit_refunds dr WHERE dr.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND dr.created_at >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND dr.created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
          UNION ALL
          SELECT pro.created_at AS tx_date, 'ORDER_REFUND' AS tx_type, 'PAYOS_PAYOUT' AS payment_method
          FROM payment_refund_obligations pro INNER JOIN orders o ON o.order_id = pro.order_id
          WHERE o.customer_id = ${customerId}
            ${dateRange.fromDate ? Prisma.sql`AND pro.created_at >= ${dateRange.fromDate}` : Prisma.empty}
            ${dateRange.toDateExclusive ? Prisma.sql`AND pro.created_at < ${dateRange.toDateExclusive}` : Prisma.empty}
        )
        SELECT COUNT(*)::int AS count FROM unified
        WHERE 1=1
          ${typeFilter ? Prisma.sql`AND tx_type = ${typeFilter}` : Prisma.empty}
          ${methodFilter ? Prisma.sql`AND payment_method = ${methodFilter}` : Prisma.empty}
      `),
    ]);

    return {
      items: rows.map((r) => ({
        date: r.tx_date,
        referenceCode: r.ref_code,
        type: r.tx_type,
        storeName: r.store_name || null,
        paymentMethod: r.payment_method,
        amount: Number(r.amount || 0),
        status: r.status,
        maskedAccount: r.masked_account || null,
        originReference: r.origin_ref,
      })),
      total: Number(countRows[0]?.count || 0),
      page,
      pageSize,
    };
  }
}
