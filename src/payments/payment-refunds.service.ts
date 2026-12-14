import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PaymentRefundsRepository } from './payment-refunds.repository';
import {
  PayOSPayoutIndeterminateException,
  PayOSPayoutPreDispatchException,
  PayOSPayoutService,
} from './payos-payout.service';
import {
  verifyPayosPayoutEvidence,
  verifyPayosPayoutRejectionEvidence,
} from './payos-payout-verifier';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import { normalizeBankBin } from '../common/utils/bank-identifier.util';
import { NotificationsService } from '../notifications/notifications.service';
import { EventsGateway } from '../websocket/events.gateway';

export function toPaymentRefundObligationDto(
  obligation: any,
  options?: { includeOrderDetails?: boolean },
) {
  if (!obligation) return null;
  return {
    obligationId: obligation.obligationId?.toString(),
    orderId: obligation.orderId?.toString(),
    storeId: obligation.order?.storeId ? obligation.order.storeId.toString() : null,
    sourcePaymentTransactionId: obligation.sourcePaymentTransactionId
      ? obligation.sourcePaymentTransactionId.toString()
      : null,
    receiptId: obligation.receiptId?.toString(),
    obligationType: obligation.obligationType,
    refundAmount: Number(obligation.refundAmount),
    currency: obligation.currency,
    status: obligation.status,
    recipientVerificationStatus: obligation.recipientVerificationStatus,
    verificationNote: obligation.verificationNote ?? null,
    customerBankAccountId: obligation.customerBankAccountId
      ? obligation.customerBankAccountId.toString()
      : null,
    targetBankBin: obligation.targetBankBin ?? null,
    targetAccountMasked: obligation.targetAccountMasked ?? null,
    targetAccountName: obligation.targetAccountName ?? null,
    snapshotLockedAt: obligation.snapshotLockedAt ?? null,
    activePayoutAttemptId: obligation.activePayoutAttemptId
      ? obligation.activePayoutAttemptId.toString()
      : null,
    settledAttemptId: obligation.settledAttemptId
      ? obligation.settledAttemptId.toString()
      : null,
    refundedAt: obligation.refundedAt ?? null,
    failureReason: obligation.failureReason ?? null,
    createdAt: obligation.createdAt,
    updatedAt: obligation.updatedAt,
    receipt: obligation.receipt
      ? {
        receiptId: obligation.receipt.receiptId?.toString(),
        provider: obligation.receipt.provider,
        channel: obligation.receipt.channel,
        providerTransactionRef: obligation.receipt.providerTransactionRef,
        amount: Number(obligation.receipt.amount),
        classification: obligation.receipt.classification,
        sourceBankBin: obligation.receipt.sourceBankBin ?? null,
        sourceAccountMasked: obligation.receipt.sourceAccountMasked ?? null,
        sourceEvidenceStatus: obligation.receipt.sourceEvidenceStatus,
        receivedAt: obligation.receipt.receivedAt,
      }
      : undefined,
    order: obligation.order
      ? {
        orderId: obligation.order.orderId?.toString(),
        orderCode: obligation.order.orderCode,
        orderStatus: obligation.order.orderStatus,
        paymentStatus: obligation.order.paymentStatus,
        isGuestOrder: obligation.order.customerId == null,
        storeId: obligation.order.storeId?.toString(),
        ...(options?.includeOrderDetails
          ? {
            createdAt: obligation.order.createdAt ?? null,
            orderDate: obligation.order.orderDate ?? null,
            totalAmount:
              obligation.order.totalAmount != null
                ? Number(obligation.order.totalAmount)
                : undefined,
            shippingRecipientName: obligation.order.shippingRecipientName ?? null,
            shippingPhone: obligation.order.shippingPhone ?? null,
            shippingAddress: obligation.order.shippingAddress ?? null,
            customer: obligation.order.customer
              ? {
                fullName: obligation.order.customer.user?.fullName ?? null,
                phone: obligation.order.customer.phone ?? null,
              }
              : null,
            store: obligation.order.store
              ? {
                storeId: obligation.order.store.storeId?.toString(),
                name: obligation.order.store.name ?? null,
                code: obligation.order.store.code ?? null,
              }
              : null,
            items: Array.isArray(obligation.order.items)
              ? obligation.order.items.map((item: any) => ({
                orderItemId: item.orderItemId?.toString(),
                productId: item.productId?.toString(),
                productName: item.productNameSnapshot,
                unitPrice: Number(item.unitPriceSnapshot),
                discountPercent:
                  item.discountPercentSnapshot != null
                    ? Number(item.discountPercentSnapshot)
                    : 0,
                discountAmount:
                  item.discountAmountSnapshot != null
                    ? Number(item.discountAmountSnapshot)
                    : 0,
                finalUnitPrice: Number(item.finalUnitPrice),
                quantity: Number(item.quantity),
                itemSubtotal: Number(item.itemSubtotal),
              }))
              : [],
          }
          : {}),
      }
      : undefined,
    payoutAttempts: Array.isArray(obligation.payoutAttempts)
      ? obligation.payoutAttempts.map((a: any) => ({
        attemptId: a.attemptId?.toString(),
        attemptNumber: a.attemptNumber,
        payoutProvider: a.payoutProvider,
        payoutReference: a.payoutReference,
        providerPayoutId: a.providerPayoutId ?? null,
        providerTransactionId: a.providerTransactionId ?? null,
        status: a.status,
        dispatchedAt: a.dispatchedAt ?? null,
        reconciledAt: a.reconciledAt ?? null,
        reconcileAttempts: a.reconcileAttempts,
        responseCode: a.responseCode ?? null,
        failureReason: a.failureReason ?? null,
        createdAt: a.createdAt,
      }))
      : undefined,
    verifiedVoucher: obligation.verifiedVoucher
      ? {
        voucherId: obligation.verifiedVoucher.voucherId?.toString(),
        providerPayoutId: obligation.verifiedVoucher.providerPayoutId,
        providerTransactionId: obligation.verifiedVoucher.providerTransactionId,
        payoutReference: obligation.verifiedVoucher.payoutReference,
        verifiedAmount: Number(obligation.verifiedVoucher.verifiedAmount),
        verifiedAt: obligation.verifiedVoucher.verifiedAt,
      }
      : undefined,
  };
}

@Injectable()
export class PaymentRefundsService {
  private readonly logger = new Logger(PaymentRefundsService.name);

  constructor(
    private readonly repo: PaymentRefundsRepository,
    @Optional() @Inject(PayOSPayoutService) private readonly payosPayoutService?: PayOSPayoutService,
    @Optional() @Inject(NotificationsService) private readonly notificationsService?: NotificationsService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) { }

  assertSuperAdmin(user?: any) {
    if (!user || user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Chỉ SUPER_ADMIN mới có quyền phát lệnh hoặc chốt đối soát hoàn tiền PayOS.',
      );
    }
  }

  private assertStoreOwnerIdentity(user?: any): { ownerUserId: bigint; storeId: bigint } {
    if (!user || user.role !== 'STORE_OWNER') {
      throw new ForbiddenException({
        errorCode: 'REFUND_STORE_ACCESS_DENIED',
        message: 'Chỉ chủ cửa hàng (STORE_OWNER) mới có quyền xem hoặc thực hiện hoàn tiền đơn hủy của cửa hàng.',
      });
    }
    const rawUserId = user.userId || user.id;
    const rawStoreId = user.storeId;
    if (!rawUserId || !/^\d+$/.test(String(rawUserId)) || !rawStoreId || !/^\d+$/.test(String(rawStoreId))) {
      throw new ForbiddenException({
        errorCode: 'REFUND_STORE_ACCESS_DENIED',
        message: 'Tài khoản chủ cửa hàng thiếu thông tin định danh cửa hàng hợp lệ (storeId).',
      });
    }
    return { ownerUserId: BigInt(rawUserId), storeId: BigInt(rawStoreId) };
  }

  private async assertStoreOwnerObligationAccess(idParam: string | number | bigint, user?: any) {
    const { ownerUserId, storeId } = this.assertStoreOwnerIdentity(user);
    if (!/^\d+$/.test(String(idParam))) {
      throw new BadRequestException('Mã nghĩa vụ hoàn tiền không hợp lệ');
    }
    const obligationId = BigInt(idParam);
    const obl = await this.repo.findObligationWithStoreForOwnerCheck(obligationId);
    if (!obl) {
      throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
    }
    if (obl.obligationType !== 'ORDER_REFUND' || obl.order?.customerId == null) {
      throw new ForbiddenException({
        errorCode: 'REFUND_NOT_ELIGIBLE',
        message: 'Nghĩa vụ hoàn tiền này thuộc quyền xử lý của Quản trị viên nền tảng.',
      });
    }
    if (
      !obl.order?.store ||
      BigInt(obl.order.storeId) !== storeId ||
      BigInt(obl.order.store.ownerUserId) !== ownerUserId
    ) {
      throw new ForbiddenException({
        errorCode: 'REFUND_STORE_ACCESS_DENIED',
        message: 'Bạn không có quyền truy cập nghĩa vụ hoàn tiền của cửa hàng khác.',
      });
    }
    return { obligationId, obl, ownerUserId, storeId };
  }

  private isDelegatedToStoreOwner(obl: any): boolean {
    return Boolean(
      obl &&
      obl.obligationType === 'ORDER_REFUND' &&
      obl.order?.storeId != null &&
      obl.order?.customerId != null &&
      obl.status === 'READY_FOR_PAYOUT',
    );
  }

  private async enrichStoreOwnerObligationDto(
    rawObl: any,
    options?: { includeOrderDetails?: boolean },
  ) {
    const obl =
      typeof (this.repo as any).refreshPendingObligationIfEligible === 'function'
        ? await this.repo.refreshPendingObligationIfEligible(rawObl)
        : rawObl;
    const base = toPaymentRefundObligationDto(obl, options);
    if (!base) return null;
    const funding = await this.repo.getObligationFundingSummary(obl);

    let canPayout = false;
    let blockedReasonCode: string | null = null;
    let blockedReasonMessage: string | null = null;

    if (obl.status === 'REFUNDED') {
      blockedReasonCode = 'REFUND_ALREADY_SETTLED';
      blockedReasonMessage = 'Nghĩa vụ hoàn tiền đã được chi trả thành công.';
    } else if (obl.status === 'PROCESSING_PAYOUT') {
      blockedReasonCode = 'REFUND_IN_PROGRESS';
      blockedReasonMessage = 'Lệnh chi hoàn tiền đang được xử lý.';
    } else if (obl.status === 'PENDING_RECONCILIATION') {
      blockedReasonCode = 'REFUND_RECONCILIATION_REQUIRED';
      blockedReasonMessage = 'Lệnh chi đang chờ đối soát với PayOS.';
    } else if (obl.status !== 'READY_FOR_PAYOUT') {
      const statusMap: Record<string, string> = {
        SOURCE_INSUFFICIENT: 'REFUND_SOURCE_BANK_UNRESOLVED',
        SOURCE_CONFLICTING: 'REFUND_SOURCE_BANK_UNRESOLVED',
        CUSTOMER_NO_VERIFIED_BANK: 'REFUND_RECIPIENT_NOT_VERIFIED',
        GUEST_UNVERIFIED: 'REFUND_RECIPIENT_MISMATCH',
      };
      blockedReasonCode = statusMap[obl.recipientVerificationStatus] || 'REFUND_NOT_ELIGIBLE';
      blockedReasonMessage = obl.verificationNote || 'Chưa đủ điều kiện đối soát tài khoản nhận hoàn.';
    } else if (funding.shortfallAmount > 0) {
      blockedReasonCode = 'STORE_WALLET_INSUFFICIENT_BALANCE';
      blockedReasonMessage = `Số dư khả dụng ví cửa hàng không đủ để hoàn tiền (thiếu ${funding.shortfallAmount.toLocaleString('vi-VN')}đ).`;
    } else {
      canPayout = true;
    }

    return {
      ...base,
      ...funding,
      canPayout,
      blockedReasonCode,
      blockedReasonMessage,
    };
  }

  async listStoreOwnerObligations(
    query: { page?: any; pageSize?: any; status?: string; orderId?: string },
    user?: any,
  ) {
    const { ownerUserId, storeId } = this.assertStoreOwnerIdentity(user);
    const res = await this.repo.listStoreOwnerObligations({
      ownerUserId,
      storeId,
      page: query.page ? Number(query.page) : 1,
      pageSize: query.pageSize ? Number(query.pageSize) : 20,
      status: query.status,
      orderId: query.orderId && /^\d+$/.test(query.orderId) ? BigInt(query.orderId) : undefined,
    });
    const items = await Promise.all(res.items.map((item: any) => this.enrichStoreOwnerObligationDto(item)));
    return {
      items,
      total: res.total,
      page: res.page,
      pageSize: res.pageSize,
    };
  }

  async getStoreOwnerObligationById(idParam: string | bigint, user?: any) {
    const { obl } = await this.assertStoreOwnerObligationAccess(idParam, user);
    return this.enrichStoreOwnerObligationDto(obl, { includeOrderDetails: true });
  }

  async listObligations(query: { page?: any; pageSize?: any; status?: string; orderId?: string }, user?: any) {
    this.assertSuperAdmin(user);
    const res = await this.repo.listObligations({
      page: query.page ? Number(query.page) : 1,
      pageSize: query.pageSize ? Number(query.pageSize) : 20,
      status: query.status,
      orderId: query.orderId && /^\d+$/.test(query.orderId) ? BigInt(query.orderId) : undefined,
    });
    return {
      items: res.items.map((item: any) => toPaymentRefundObligationDto(item)),
      total: res.total,
      page: res.page,
      pageSize: res.pageSize,
    };
  }

  async getObligationById(idParam: string | bigint, user?: any) {
    this.assertSuperAdmin(user);
    if (!/^\d+$/.test(String(idParam))) {
      throw new BadRequestException('Mã nghĩa vụ hoàn tiền không hợp lệ');
    }
    const obl = await this.repo.findObligationById(BigInt(idParam));
    if (!obl) throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
    return toPaymentRefundObligationDto(obl);
  }

  async ensureOrderRefundObligations(orderId: bigint) {
    await this.repo['prisma'].$transaction(async (tx: any) => {
      await this.repo.ensureOrderRefundObligationsForCancelledOrderInTx(tx, orderId);
    });
    return this.repo.findObligationsForOrder(orderId);
  }

  private isDelegatedToStaticIpWorker(): boolean {
    return process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER === 'true';
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * SUPER_ADMIN financial payout initiation:
   * Phase 1 (TX): checks permissions, verified recipient ownership & source proof, conservation budget,
   * claims obligation + creates single attempt + writes OutboxEvent -> COMMIT.
   */
  async initiateObligationPayout(
    obligationIdParam: string | number | bigint,
    dto: { customerBankAccountId?: string; note?: string } = {},
    user?: any,
    options?: { dispatchNow?: boolean },
  ) {
    this.assertSuperAdmin(user);
    if (!/^\d+$/.test(String(obligationIdParam))) {
      throw new BadRequestException('Mã nghĩa vụ hoàn tiền không hợp lệ');
    }
    const obligationId = BigInt(obligationIdParam);
    const existingObl = await this.repo.findObligationById(obligationId);
    if (!existingObl) {
      throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
    }
    if (this.isDelegatedToStoreOwner(existingObl)) {
      throw new ForbiddenException({
        errorCode: 'REFUND_DELEGATED_TO_STORE_OWNER',
        message:
          'Nghĩa vụ hoàn tiền đơn hủy này đã được chuyển cho chủ cửa hàng (STORE_OWNER) thực hiện qua /api/v1/store/payment-refunds/obligations/:id/payout.',
      });
    }

    const actorUserId = user?.userId ? BigInt(user.userId) : null;
    const customerBankAccountId =
      dto?.customerBankAccountId && /^\d+$/.test(dto.customerBankAccountId)
        ? BigInt(dto.customerBankAccountId)
        : null;

    return this.executeClaimAndDispatchPayout(obligationId, actorUserId, {
      customerBankAccountId,
      note: dto?.note,
    }, options);
  }

  async initiateStoreOwnerObligationPayout(
    obligationIdParam: string | number | bigint,
    dto: { note?: string } = {},
    user?: any,
    options?: { dispatchNow?: boolean },
  ) {
    const { obligationId, ownerUserId } = await this.assertStoreOwnerObligationAccess(obligationIdParam, user);
    const result = await this.executeClaimAndDispatchPayout(
      obligationId,
      ownerUserId,
      { note: dto?.note }, // Never accept customerBankAccountId from Store Owner
      options,
    );
    const refreshed = await this.repo.findObligationWithStoreForOwnerCheck(obligationId);
    return this.enrichStoreOwnerObligationDto(refreshed || result);
  }

  private async executeClaimAndDispatchPayout(
    obligationId: bigint,
    actorUserId: bigint | null,
    claimDto: { customerBankAccountId?: bigint | null; note?: string },
    options?: { dispatchNow?: boolean },
  ) {

    const claimed = await this.repo.claimObligationForPayoutTx(obligationId, actorUserId, {
      customerBankAccountId: claimDto.customerBankAccountId ?? null,
      note: claimDto.note,
    });

    if (claimed.alreadySettled) {
      return toPaymentRefundObligationDto(claimed.obligation);
    }

    const delegated =
      options?.dispatchNow === undefined && this.isDelegatedToStaticIpWorker();
    const shouldDispatchNow =
      options?.dispatchNow !== undefined
        ? options.dispatchNow
        : !delegated && Boolean(this.payosPayoutService);

    if (shouldDispatchNow && claimed.attempt) {
      let dispatchRes: any;
      try {
        dispatchRes = await this.dispatchClaimedAttempt(
          obligationId,
          BigInt(claimed.attempt.attemptId),
        );
      } catch (err) {
        if (claimed.outboxEvent?.id) {
          const latestAtt = await this.repo['prisma'].paymentRefundPayoutAttempt
            .findUnique({
              where: { attemptId: claimed.attempt.attemptId },
              select: { status: true },
            })
            .catch(() => null);
          if (latestAtt && latestAtt.status !== 'PREPARING') {
            await this.repo['prisma'].outboxEvent
              .updateMany({
                where: { id: claimed.outboxEvent.id, status: 'PENDING' },
                data: { status: 'COMPLETED', processedAt: new Date() },
              })
              .catch(() => { });
          }
        }
        throw err;
      }
      if (
        claimed.outboxEvent?.id &&
        dispatchRes?.action !== 'PREFLIGHT_RETRY_PENDING' &&
        dispatchRes?.action !== 'IN_FLIGHT_PREFLIGHT'
      ) {
        await this.repo['prisma'].outboxEvent
          .updateMany({
            where: { id: claimed.outboxEvent.id, status: 'PENDING' },
            data: { status: 'COMPLETED', processedAt: new Date() },
          })
          .catch(() => { });
      }
      if (dispatchRes?.action === 'PRE_DISPATCH_REJECTED' || dispatchRes?.action === 'BLOCKED_SOURCE_CONFLICT') {
        const latestRejected = await this.repo.findObligationById(obligationId);
        throw new BadRequestException(
          latestRejected?.failureReason ||
          dispatchRes?.reason ||
          'PayOS từ chối yêu cầu chi hoàn tiền hoặc nguồn thu có xung đột trước khi chuyển tiền.',
        );
      }
      if (dispatchRes?.obligation) {
        return dispatchRes.obligation;
      }
      const latest = await this.repo.findObligationById(obligationId);
      return toPaymentRefundObligationDto(latest);
    }

    if (delegated && claimed.attempt) {
      const waitMs = Number(process.env.PAYOS_PAYOUT_DELEGATE_WAIT_MS) || 12000;
      const deadlineMs = Date.now() + waitMs;
      while (Date.now() < deadlineMs) {
        await this.sleep(600);
        // Read outboxRow BEFORE latestObl: worker marks outbox COMPLETED strictly after committing
        // obligation/attempt updates, so this ordering prevents returning a stale PROCESSING_PAYOUT snapshot.
        const outboxRow = claimed.outboxEvent?.id
          ? await this.repo['prisma'].outboxEvent
            .findUnique({
              where: { id: claimed.outboxEvent.id },
              select: { status: true },
            })
            .catch(() => null)
          : null;
        const latestObl = await this.repo.findObligationById(obligationId);
        const targetAtt = latestObl?.payoutAttempts?.find(
          (a: any) => BigInt(a.attemptId) === BigInt(claimed.attempt.attemptId),
        );
        if (
          !latestObl ||
          latestObl.status === 'REFUNDED' ||
          latestObl.status === 'READY_FOR_PAYOUT' ||
          (targetAtt &&
            ['FAILED', 'SUCCEEDED', 'PENDING_RECONCILIATION'].includes(targetAtt.status)) ||
          outboxRow?.status === 'COMPLETED' ||
          outboxRow?.status === 'FAILED'
        ) {
          if (latestObl?.status === 'READY_FOR_PAYOUT' && targetAtt?.status === 'FAILED') {
            throw new BadRequestException(
              latestObl.failureReason ||
              'PayOS từ chối yêu cầu chi hoàn tiền hoặc nguồn thu có xung đột trước khi chuyển tiền.',
            );
          }
          return toPaymentRefundObligationDto(latestObl || claimed.obligation);
        }
      }
      const latestAfterPoll = await this.repo.findObligationById(obligationId);
      return toPaymentRefundObligationDto(latestAfterPoll || claimed.obligation);
    }

    return toPaymentRefundObligationDto(claimed.obligation);
  }

  /**
   * Executes post-commit PayOS payout dispatch for a previously claimed obligation & attempt.
   * Separates pre-POST preflight GET lookup (attempt stays PREPARING with short lease) from the
   * true POST boundary (DISPATCHING) and re-checks live receipt conflict before any POST.
   */
  async dispatchClaimedAttempt(
    obligationId: bigint,
    attemptId: bigint,
  ): Promise<{ settled: boolean; action?: string; reason?: string; obligation?: any }> {
    const preflight = await this.repo.authorizeAttemptPreflightTx(obligationId, attemptId);

    if (preflight.action === 'ALREADY_SETTLED') {
      return { settled: true, action: preflight.action };
    }
    if (
      preflight.action === 'NOT_FOUND' ||
      preflight.action === 'STALE' ||
      preflight.action === 'ALREADY_FAILED' ||
      preflight.action === 'INVALID_SNAPSHOT' ||
      preflight.action === 'BLOCKED_SOURCE_CONFLICT' ||
      preflight.action === 'IN_FLIGHT_PREFLIGHT'
    ) {
      return {
        settled: false,
        action: preflight.action,
        reason: (preflight as any).reason,
      };
    }
    if (preflight.action === 'RECOVER_PRIOR') {
      return this.reconcileAttempt(obligationId, attemptId);
    }

    if (!this.payosPayoutService) {
      await this.repo.markAttemptFailedAndReleaseTx({
        obligationId,
        attemptId,
        failureReason: 'PayOSPayoutService chưa được cấu hình',
      });
      throw new InternalServerErrorException('PayOSPayoutService chưa sẵn sàng');
    }

    const obl = preflight.obligation;
    const att = preflight.attempt;

    const toBin = normalizeBankBin(obl.targetBankBin);
    if (!toBin || !obl.targetAccountEncrypted || !obl.targetAccountHash) {
      await this.repo.markAttemptFailedAndReleaseTx({
        obligationId,
        attemptId,
        failureReason: 'Snapshot thụ hưởng không hợp lệ (BIN/Encrypted/Hash)',
      });
      throw new BadRequestException('Snapshot tài khoản thụ hưởng không hợp lệ');
    }

    let toAccountNumber = '';
    try {
      toAccountNumber = CryptoVaultUtil.decryptAccountNumber(obl.targetAccountEncrypted).trim();
    } catch (err: any) {
      await this.repo.releaseAttemptPreflightRetryableTx({
        obligationId,
        attemptId,
        reason: `Lỗi giải mã snapshot tài khoản trước gửi: ${err?.message}`,
      });
      throw err;
    }

    if (CryptoVaultUtil.computeDeterministicAccountHash(toAccountNumber) !== obl.targetAccountHash) {
      await this.repo.markAttemptFailedAndReleaseTx({
        obligationId,
        attemptId,
        failureReason: 'Hash tài khoản giải mã không khớp snapshot đã khóa.',
      });
      throw new ConflictException('Hash tài khoản nhận không khớp snapshot.');
    }

    // Check existing provider state by exact payoutReference BEFORE moving to DISPATCHING
    const preLookup = await this.lookupProviderPayoutByReferenceOrId(
      att.payoutReference,
      att.providerPayoutId,
    );
    if (preLookup.indeterminate) {
      await this.repo.releaseAttemptPreflightRetryableTx({
        obligationId,
        attemptId,
        reason: preLookup.reason || 'Pre-dispatch GET lookup tạm thời lỗi trước khi gọi POST',
      });
      return { settled: false, action: 'PREFLIGHT_RETRY_PENDING' };
    }
    if (preLookup.payoutData) {
      return this.applyProviderVerificationResult(obl, att, preLookup.payoutData, att.initiatedByUserId ?? null);
    }

    // Linearization Point (TX Phase 2): re-lock & re-check source conflicts right before POST createPayout
    const dispatchAuth = await this.repo.commitAttemptDispatchingTx(obligationId, attemptId);
    if (dispatchAuth.action === 'ALREADY_SETTLED') {
      return { settled: true, action: dispatchAuth.action };
    }
    if (dispatchAuth.action !== 'DISPATCH') {
      return {
        settled: false,
        action: dispatchAuth.action,
        reason: (dispatchAuth as any).reason,
      };
    }

    const lockedObl = dispatchAuth.obligation;
    const lockedAtt = dispatchAuth.attempt;

    let payoutResult: any;
    try {
      payoutResult = await this.payosPayoutService.createPayout({
        referenceId: lockedAtt.payoutReference,
        amount: Math.round(Number(lockedObl.refundAmount)),
        description: `Hoan tien don ${lockedObl.orderId}`.slice(0, 25),
        toBin,
        toAccountNumber,
      });
    } catch (err: any) {
      const isDefinitePreDispatch =
        !(err instanceof PayOSPayoutIndeterminateException) &&
        err instanceof PayOSPayoutPreDispatchException;

      if (isDefinitePreDispatch) {
        await this.repo.markAttemptFailedAndReleaseTx({
          obligationId,
          attemptId,
          responseCode: err.payosCode,
          failureReason: `PayOS từ chối trước chi: ${err.message}`,
        });
        return { settled: false, action: 'PRE_DISPATCH_REJECTED' };
      }

      // Timeout, crash window, network 5xx or indeterminate AFTER POST entry -> keep exact reference for reconciliation.
      await this.repo.markAttemptPendingReconciliationTx({
        obligationId,
        attemptId,
        responseCode: err?.payosCode || null,
        reason: `Kết quả createPayout chưa xác định: ${err?.message || 'Timeout/Error'}`,
      });
      return { settled: false, action: 'PENDING_RECONCILIATION' };
    }

    const returnedPayoutId = payoutResult?.data?.id ? String(payoutResult.data.id).trim() : null;
    return this.applyProviderVerificationResult(
      lockedObl,
      { ...lockedAtt, providerPayoutId: returnedPayoutId || lockedAtt.providerPayoutId },
      payoutResult?.data || null,
      lockedAtt.initiatedByUserId ?? null,
    );
  }

  /**
   * Reconciles an attempt (or completes preflight+dispatch if a prior GET pre-lookup failed before POST).
   */
  async reconcileAttempt(obligationId: bigint, attemptId: bigint, actorUserId?: bigint | null) {
    const obl = await this.repo.findObligationById(obligationId);
    if (!obl) throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
    if (obl.status === 'REFUNDED') {
      return { settled: true, obligation: toPaymentRefundObligationDto(obl) };
    }

    const att = obl.payoutAttempts?.find((a: any) => BigInt(a.attemptId) === attemptId);
    if (!att) throw new NotFoundException('Không tìm thấy lượt chi trả payout');
    if (att.status === 'FAILED') {
      return { settled: false, obligation: toPaymentRefundObligationDto(obl) };
    }
    if (att.status === 'PREPARING' && att.dispatchedAt == null) {
      await this.dispatchClaimedAttempt(obligationId, attemptId);
      const updatedPrep = await this.repo.findObligationById(obligationId);
      return {
        settled: updatedPrep?.status === 'REFUNDED',
        obligation: toPaymentRefundObligationDto(updatedPrep),
      };
    }
    if (!this.payosPayoutService) {
      throw new InternalServerErrorException('PayOSPayoutService chưa sẵn sàng để đối soát');
    }

    const lookup = await this.lookupProviderPayoutByReferenceOrId(
      att.payoutReference,
      att.providerPayoutId,
    );
    if (lookup.indeterminate || !lookup.payoutData) {
      await this.repo.markAttemptPendingReconciliationTx({
        obligationId,
        attemptId,
        providerPayoutId: lookup.discoveredPayoutId || att.providerPayoutId || null,
        reason: lookup.reason || 'Chưa có phản hồi terminal từ PayOS để đối soát',
      });
      const updated = await this.repo.findObligationById(obligationId);
      return { settled: false, obligation: toPaymentRefundObligationDto(updated) };
    }

    return this.applyProviderVerificationResult(
      obl,
      att,
      lookup.payoutData,
      actorUserId ?? att.initiatedByUserId ?? null,
    );
  }

  async syncObligationStatus(obligationIdParam: string | bigint, user?: any) {
    this.assertSuperAdmin(user);
    if (!/^\d+$/.test(String(obligationIdParam))) {
      throw new BadRequestException('Mã nghĩa vụ hoàn tiền không hợp lệ');
    }
    const obligationId = BigInt(obligationIdParam);
    const obl = await this.repo.findObligationById(obligationId);
    if (!obl) throw new NotFoundException('Không tìm thấy nghĩa vụ hoàn tiền');
    return this.executeSyncObligationStatus(obligationId, obl, user);
  }

  async syncStoreOwnerObligationStatus(obligationIdParam: string | bigint, user?: any) {
    const { obligationId, obl } = await this.assertStoreOwnerObligationAccess(obligationIdParam, user);
    const res: any = await this.executeSyncObligationStatus(obligationId, obl, user);
    const refreshed = await this.repo.findObligationWithStoreForOwnerCheck(obligationId);
    return {
      ...res,
      obligation: await this.enrichStoreOwnerObligationDto(refreshed || res?.obligation),
    };
  }

  private async executeSyncObligationStatus(obligationId: bigint, obl: any, user?: any) {

    if (obl.status === 'REFUNDED') {
      return { settled: true, obligation: toPaymentRefundObligationDto(obl) };
    }
    if (!obl.activePayoutAttemptId) {
      throw new BadRequestException('Nghĩa vụ hoàn tiền chưa có lượt chi trả đang xử lý để đồng bộ.');
    }

    if (this.isDelegatedToStaticIpWorker()) {
      const now = new Date();
      await this.repo['prisma']?.paymentRefundPayoutAttempt
        ?.updateMany?.({
          where: {
            attemptId: BigInt(obl.activePayoutAttemptId),
            status: { in: ['PENDING_RECONCILIATION', 'PREPARING'] },
          },
          data: { nextReconcileAt: now },
        })
        ?.catch?.(() => { });

      await this.repo['prisma']?.outboxEvent
        ?.updateMany?.({
          where: {
            eventType: 'PAYMENT_REFUND_PAYOUT',
            status: 'PENDING',
            nextAttemptAt: { gt: now },
          },
          data: { nextAttemptAt: now },
        })
        ?.catch?.(() => { });

      let latestObl = obl;
      const deadlineMs = Date.now() + (Number(process.env.PAYOS_PAYOUT_DELEGATE_SYNC_WAIT_MS) || 3500);
      while (Date.now() < deadlineMs) {
        await this.sleep(500);
        const refreshed = await this.repo.findObligationById(obligationId);
        if (!refreshed) break;
        latestObl = refreshed;
        const targetAtt = refreshed.payoutAttempts?.find(
          (a: any) => BigInt(a.attemptId) === BigInt(obl.activePayoutAttemptId),
        );
        if (refreshed.status === 'REFUNDED') {
          return { settled: true, obligation: toPaymentRefundObligationDto(refreshed) };
        }
        if (
          refreshed.status === 'READY_FOR_PAYOUT' ||
          targetAtt?.status === 'FAILED' ||
          targetAtt?.status === 'SUCCEEDED'
        ) {
          return { settled: false, obligation: toPaymentRefundObligationDto(refreshed) };
        }
      }
      return {
        settled: latestObl?.status === 'REFUNDED',
        obligation: toPaymentRefundObligationDto(latestObl),
      };
    }

    return this.reconcileAttempt(
      obligationId,
      BigInt(obl.activePayoutAttemptId),
      user?.userId ? BigInt(user.userId) : null,
    );
  }

  /**
   * Handles authenticated PayOS Payout Webhook routed from PayoutWebhookController.
   */
  async processSignedPayoutWebhook(signedData: any, desc?: string) {
    const candidateRef =
      signedData?.referenceId ||
      (Array.isArray(signedData?.transactions) && signedData.transactions[0]?.referenceId) ||
      null;

    if (!candidateRef) {
      return { handled: false, success: true, message: 'Missing referenceId' };
    }

    const attempt = await this.repo.findAttemptByPayoutReference(String(candidateRef).trim());
    if (!attempt) {
      return { handled: false };
    }

    const obl = attempt.obligation;
    if (obl.status === 'REFUNDED' || attempt.status === 'SUCCEEDED') {
      return { handled: true, success: true, message: 'Nghĩa vụ hoàn tiền đã tất toán trước đó' };
    }
    if (attempt.status === 'FAILED') {
      return { handled: true, success: true, message: 'Attempt đã ở trạng thái FAILED trước đó' };
    }

    let detailPayout = signedData;
    const hasDetails = this.hasCompletePayoutTransactions(detailPayout);

    if (!hasDetails && signedData?.id) {
      if (this.isDelegatedToStaticIpWorker()) {
        await this.repo.markAttemptPendingReconciliationTx({
          obligationId: BigInt(obl.obligationId),
          attemptId: BigInt(attempt.attemptId),
          providerPayoutId: String(signedData.id).trim(),
          reason: 'Đã nhận webhook PayOS Payout, ủy quyền Node-3 đối soát chi tiết.',
          nextReconcileAt: new Date(),
        });
        const latest = await this.repo.findObligationById(BigInt(obl.obligationId));
        return {
          handled: true,
          success: true,
          message: 'Đã ghi nhận webhook và đẩy lịch đối soát ngay cho Worker IP tĩnh',
          data: { settled: latest?.status === 'REFUNDED', obligation: toPaymentRefundObligationDto(latest) },
        };
      }
      if (this.payosPayoutService) {
        try {
          const res = await this.payosPayoutService.getPayout(String(signedData.id).trim());
          if (res?.data) {
            detailPayout = res.data;
          }
        } catch (err: any) {
          this.logger.warn(
            `[PaymentRefundsService] Không thể lấy detail PayOS payout ${signedData.id}: ${err?.message}`,
          );
        }
      }
    }

    const res = await this.applyProviderVerificationResult(
      obl,
      attempt,
      detailPayout,
      attempt.initiatedByUserId ?? null,
      desc,
    );

    return {
      handled: true,
      success: true,
      message: res.settled ? 'Đã tất toán hoàn tiền thành công' : 'Đã ghi nhận webhook, giữ chờ đối soát',
      data: res,
    };
  }

  private hasCompletePayoutTransactions(payoutObj: any): boolean {
    return (
      Boolean(payoutObj?.id) &&
      Array.isArray(payoutObj?.transactions) &&
      payoutObj.transactions.length > 0 &&
      payoutObj.transactions.some(
        (t: any) =>
          t?.id &&
          (t?.referenceId || t?.reference) &&
          typeof t?.amount === 'number' &&
          (t?.toBin || t?.bin || t?.recipientBin) &&
          (t?.toAccountNumber || t?.accountNumberHash || t?.recipientAccountNumberHash) &&
          (t?.state || t?.status),
      )
    );
  }

  private async lookupProviderPayoutByReferenceOrId(
    payoutReference: string,
    providerPayoutId?: string | null,
  ): Promise<{ payoutData: any | null; indeterminate: boolean; reason?: string; discoveredPayoutId?: string }> {
    if (!this.payosPayoutService) {
      return { payoutData: null, indeterminate: true, reason: 'PayOSPayoutService unavailable' };
    }

    if (providerPayoutId) {
      const cleanId = String(providerPayoutId).trim();
      try {
        const res = await this.payosPayoutService.getPayout(cleanId);
        if (res?.data?.id) {
          return { payoutData: res.data, indeterminate: false, discoveredPayoutId: String(res.data.id).trim() };
        }
        return { payoutData: null, indeterminate: true, reason: 'getPayout thiếu data.id', discoveredPayoutId: cleanId };
      } catch (err: any) {
        return { payoutData: null, indeterminate: true, reason: err?.message, discoveredPayoutId: cleanId };
      }
    }

    try {
      const listRes = await this.payosPayoutService.getPayouts({ referenceId: payoutReference });
      if (listRes?.code && listRes.code !== '00') {
        return { payoutData: null, indeterminate: true, reason: `getPayouts error code=${listRes.code}` };
      }
      const rawList = Array.isArray(listRes?.data?.payouts)
        ? listRes.data.payouts
        : Array.isArray(listRes?.data)
          ? listRes.data
          : null;
      if (!rawList) {
        return { payoutData: null, indeterminate: true, reason: 'getPayouts response invalid shape' };
      }
      const matched = rawList.filter((p: any) => {
        if (String(p?.referenceId || p?.reference || '').trim() === payoutReference) {
          return true;
        }
        return (
          Array.isArray(p?.transactions) &&
          p.transactions.some((t: any) => String(t?.referenceId || '').trim() === payoutReference)
        );
      });
      if (matched.length > 1) {
        return {
          payoutData: null,
          indeterminate: true,
          reason: `Phát hiện ${matched.length} payout trùng reference ${payoutReference}`,
        };
      }
      if (matched.length === 1) {
        const matchedItem = matched[0];
        const matchedId = matchedItem?.id ? String(matchedItem.id).trim() : '';
        if (!matchedId) {
          return { payoutData: null, indeterminate: true, reason: 'Payout lookup item thiếu data.id' };
        }
        // PayOS GET /v1/payouts?referenceId=... already returns full transactions array.
        // Using it directly avoids a 0ms back-to-back GET /v1/payouts/{id} call that triggers PayOS HTTP 429 rate limiting.
        if (this.hasCompletePayoutTransactions(matchedItem)) {
          return { payoutData: matchedItem, indeterminate: false, discoveredPayoutId: matchedId };
        }
        try {
          const detail = await this.payosPayoutService.getPayout(matchedId);
          if (detail?.data?.id) {
            return { payoutData: detail.data, indeterminate: false, discoveredPayoutId: matchedId };
          }
          return {
            payoutData: null,
            indeterminate: true,
            reason: 'getPayout detail thiếu data.id',
            discoveredPayoutId: matchedId,
          };
        } catch (detailErr: any) {
          return {
            payoutData: null,
            indeterminate: true,
            reason: detailErr?.message,
            discoveredPayoutId: matchedId,
          };
        }
      }
      return { payoutData: null, indeterminate: false };
    } catch (err: any) {
      return { payoutData: null, indeterminate: true, reason: err?.message };
    }
  }

  private async applyProviderVerificationResult(
    obl: any,
    att: any,
    payoutData: any,
    settledByUserId: bigint | null,
    desc?: string,
  ) {
    const providerPayoutId = payoutData?.id ? String(payoutData.id).trim() : att.providerPayoutId;
    if (!payoutData) {
      await this.repo.markAttemptPendingReconciliationTx({
        obligationId: BigInt(obl.obligationId),
        attemptId: BigInt(att.attemptId),
        providerPayoutId,
        reason: 'Phản hồi PayOS không chứa payload detail',
      });
      const latest = await this.repo.findObligationById(BigInt(obl.obligationId));
      return { settled: false, obligation: toPaymentRefundObligationDto(latest) };
    }

    const criteria = {
      amount: Math.round(Number(obl.refundAmount)),
      payoutReference: att.payoutReference,
      targetBankBin: normalizeBankBin(obl.targetBankBin),
      targetAccountHash: obl.targetAccountHash,
      expectedPayoutId: att.providerPayoutId || undefined,
    };

    const successVerif = verifyPayosPayoutEvidence(payoutData, criteria);
    if (successVerif.isVerified) {
      // Fail-closed: detail transaction ID must be present so global voucher uniqueness can lock it
      if (!successVerif.matchedTxId || !successVerif.matchedTxId.trim()) {
        await this.repo.markAttemptPendingReconciliationTx({
          obligationId: BigInt(obl.obligationId),
          attemptId: BigInt(att.attemptId),
          providerPayoutId: successVerif.providerPayoutId,
          reason: 'Thiếu providerTransactionId (matchedTxId) trong chi tiết payout để bảo vệ chống tái sử dụng chứng từ.',
        });
        const latest = await this.repo.findObligationById(BigInt(obl.obligationId));
        return { settled: false, obligation: toPaymentRefundObligationDto(latest) };
      }

      let settled: any;
      try {
        settled = await this.repo.settleRefundSuccessAtomicTx({
          obligationId: BigInt(obl.obligationId),
          attemptId: BigInt(att.attemptId),
          providerPayoutId: successVerif.providerPayoutId,
          providerTransactionId: successVerif.matchedTxId.trim(),
          payoutReference: att.payoutReference,
          verifiedAmount: successVerif.reportedAmount,
          settledByUserId,
        });
      } catch (settleErr: any) {
        if (!(settleErr instanceof ConflictException)) {
          await this.repo
            .markAttemptPendingReconciliationTx({
              obligationId: BigInt(obl.obligationId),
              attemptId: BigInt(att.attemptId),
              providerPayoutId: successVerif.providerPayoutId,
              reason: `Lỗi lưu kết quả tất toán DB: ${settleErr?.message || 'Unknown error'}`.slice(0, 500),
            })
            .catch(() => { });
        }
        throw settleErr;
      }

      await this.emitSettlementSideEffects(obl, settled.obligation);
      return { settled: true, obligation: toPaymentRefundObligationDto(settled.obligation) };
    }

    const rejectionVerif = verifyPayosPayoutRejectionEvidence(payoutData, criteria);
    if (rejectionVerif.isVerified) {
      await this.repo.markAttemptFailedAndReleaseTx({
        obligationId: BigInt(obl.obligationId),
        attemptId: BigInt(att.attemptId),
        providerPayoutId: rejectionVerif.providerPayoutId,
        failureReason: rejectionVerif.reason || desc || 'PayOS xác nhận giao dịch chi trả thất bại',
        allowFromReconcile: true,
      });
      const latest = await this.repo.findObligationById(BigInt(obl.obligationId));
      this.emitRefundLifecycleEvent(obl, 'FAILED', rejectionVerif.reason || desc);
      return { settled: false, obligation: toPaymentRefundObligationDto(latest) };
    }

    await this.repo.markAttemptPendingReconciliationTx({
      obligationId: BigInt(obl.obligationId),
      attemptId: BigInt(att.attemptId),
      providerPayoutId,
      reason: successVerif.reason || rejectionVerif.reason || 'Đang chờ PayOS tất toán hoàn tất',
    });
    const latest = await this.repo.findObligationById(BigInt(obl.obligationId));
    this.emitRefundLifecycleEvent(obl, 'PENDING_RECONCILIATION', successVerif.reason || rejectionVerif.reason);
    return { settled: false, obligation: toPaymentRefundObligationDto(latest) };
  }

  private emitRefundLifecycleEvent(obl: any, status: string, reason?: string) {
    try {
      const order = obl?.order;
      const payload = {
        obligationId: obl?.obligationId?.toString(),
        orderId: order?.orderId?.toString(),
        orderCode: order?.orderCode,
        storeId: order?.storeId?.toString(),
        status,
        reason,
      };
      if (order?.storeId) {
        this.eventsGateway?.emitToStore?.(order.storeId.toString(), 'ORDER_REFUND_UPDATED', payload);
        if (status === 'FAILED') {
          this.eventsGateway?.emitToStore?.(order.storeId.toString(), 'WALLET_UPDATED', {
            storeId: order.storeId.toString(),
            reason: 'ORDER_REFUND_RELEASE',
            orderId: order.orderId?.toString(),
          });
        }
      }
      if (order?.customerId) {
        this.eventsGateway?.emitToCustomer?.(order.customerId.toString(), 'ORDER_REFUND_UPDATED', payload);
      }
      this.eventsGateway?.emitToAdmin?.('ORDER_REFUND_UPDATED', payload);
    } catch { /* Non-fatal WS emit */ }
  }

  private async emitSettlementSideEffects(prevObl: any, settledObl: any) {
    try {
      const order = settledObl?.order || prevObl?.order;
      if (!order) return;
      let customerUserId: bigint | null = null;
      if (order.customerId) {
        const custProfile = await this.repo['prisma']?.customerProfile
          ?.findUnique?.({
            where: { customerId: BigInt(order.customerId) },
            select: { userId: true },
          })
          ?.catch?.(() => null);
        if (custProfile?.userId) {
          customerUserId = BigInt(custProfile.userId);
        }
      }
      if (customerUserId && this.notificationsService) {
        await this.notificationsService
          .createAndDispatchNotification({
            userId: customerUserId,
            type: 'ORDER_REFUNDED',
            title: 'Hoàn tiền đơn hàng thành công',
            body: `Khoản hoàn ${Number(settledObl.refundAmount).toLocaleString('vi-VN')} VND cho đơn hàng #${order.orderCode} đã được chi trả thành công.`,
            data: {
              orderId: order.orderId.toString(),
              orderCode: order.orderCode,
              obligationId: settledObl.obligationId.toString(),
              refundAmount: Number(settledObl.refundAmount),
              orderPaymentStatus: order.paymentStatus || 'REFUNDED',
            },
            idempotencyKey: `payment_refund_obl:${settledObl.obligationId.toString()}:refunded`,
          })
          .catch(() => { });
      }
      if (this.eventsGateway) {
        const eventPayload = {
          orderId: order.orderId.toString(),
          orderCode: order.orderCode,
          obligationId: settledObl.obligationId.toString(),
          refundAmount: Number(settledObl.refundAmount),
          orderPaymentStatus: order.paymentStatus || 'REFUNDED',
          paymentStatus: order.paymentStatus || 'REFUNDED',
        };
        if (order.storeId) {
          this.eventsGateway.emitToStore(order.storeId.toString(), 'ORDER_REFUNDED', eventPayload);
          this.eventsGateway.emitToStore(order.storeId.toString(), 'WALLET_UPDATED', {
            storeId: order.storeId.toString(),
            reason: 'ORDER_REFUND_DEBIT',
            orderId: order.orderId.toString(),
          });
        }
        if (order.customerId) {
          this.eventsGateway.emitToCustomer(
            order.customerId.toString(),
            'ORDER_REFUNDED',
            eventPayload,
          );
        }
        if (customerUserId) {
          this.eventsGateway.emitToUser?.(
            customerUserId.toString(),
            'ORDER_REFUNDED',
            eventPayload,
          );
        }
        this.eventsGateway.emitToAdmin?.('ORDER_REFUNDED', eventPayload);
      }
    } catch {
      // Side effects never roll back committed refund settlement
    }
  }
}
