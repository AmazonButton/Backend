import { Injectable, Logger, Inject, Optional, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RentalsRepository } from './rentals.repository';
import { NotificationsService } from '../notifications/notifications.service';
import { PayOSPayoutService, PayOSPayoutPreDispatchException } from '../payments/payos-payout.service';
import { CryptoVaultUtil } from '../common/utils/crypto-vault.util';
import {
  verifyDepositRefundPayoutEvidence,
  verifyDepositRefundPayoutRejectionEvidence,
} from './deposit-payout-verifier';
import * as crypto from 'crypto';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { invalidateRentalMutationCaches } from './rental-cache-invalidation';
import { EventsGateway } from '../websocket/events.gateway';

const DISPATCH_ATTEMPTED_MARKER = 'PAYOS_DISPATCH_ATTEMPTED:';

@Injectable()
export class OutboxConsumerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxConsumerService.name);
  private timer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RentalsRepository) private readonly rentalsRepo: RentalsRepository,
    @Inject(NotificationsService) private readonly notificationsService: NotificationsService,
    @Optional() @Inject(PayOSPayoutService) private readonly payosPayoutService?: PayOSPayoutService,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) { }

  private isPayoutWorkerDisabled(): boolean {
    return (
      process.env.PAYOS_PAYOUT_WORKER_ENABLED === 'false' ||
      process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER === 'true'
    );
  }

  onModuleInit() {
    // R06: Tự động chạy worker định kỳ kiểm tra và xử lý sự kiện
    this.timer = setInterval(async () => {
      try {
        await this.processPendingEvents(10);
      } catch (err: any) {
        this.logger.error(`[OutboxConsumer] Định kỳ xử lý sự kiện gặp lỗi: ${err.message}`);
      }
    }, 5000);
    if (this.timer.unref) {
      this.timer.unref();
    }

    // Periodic static-IP reconciler for PENDING_PAYOUT deposit refunds
    this.reconcileTimer = setInterval(async () => {
      if (this.isPayoutWorkerDisabled()) return;
      try {
        await this.reconcilePendingDepositRefunds(10);
      } catch (err: any) {
        this.logger.error(`[OutboxConsumer] Định kỳ đối soát hoàn cọc gặp lỗi: ${err.message}`);
      }
    }, 120_000);
    if (this.reconcileTimer.unref) {
      this.reconcileTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private async lookupPayosPayoutByRefundCode(refundCode: string): Promise<{
    existingPayoutData: any | null;
    lookupFailed: boolean;
    matchedMissingId: boolean;
    detailMissingData: boolean;
    listEmpty: boolean;
    errorMessage?: string;
  }> {
    let existingPayoutData: any | null = null;
    let lookupFailed = false;
    let matchedMissingId = false;
    let detailMissingData = false;
    let listEmpty = false;
    let errorMessage: string | undefined;

    if (!this.payosPayoutService || !refundCode) {
      return { existingPayoutData: null, lookupFailed: true, matchedMissingId, detailMissingData, listEmpty, errorMessage: 'Missing PayOS service or refundCode' };
    }

    try {
      const listRes = await this.payosPayoutService.getPayouts({ referenceId: refundCode });
      if (listRes?.code && listRes.code !== '00') {
        throw new Error(`PayOS getPayouts trả về mã lỗi: ${listRes.code} (${listRes.desc || 'Unknown'})`);
      }

      const rawList = Array.isArray(listRes?.data?.payouts)
        ? listRes.data.payouts
        : Array.isArray(listRes?.data)
          ? listRes.data
          : null;

      if (!rawList) {
        throw new Error('Phản hồi tra cứu danh sách payout không hợp lệ hoặc thiếu mảng dữ liệu (data.payouts) từ PayOS');
      }

      const matched = rawList.filter(
        (p: any) => p?.referenceId && String(p.referenceId).trim() === String(refundCode).trim(),
      );
      if (matched.length > 1) {
        this.logger.error(`[OutboxConsumer] Phát hiện nhiều payout trùng mã reference ${refundCode} trên PayOS`);
        throw new Error(`Phát hiện nhiều payout trùng mã tham chiếu ${refundCode} trên PayOS, cần đối soát thủ công`);
      }
      if (matched.length === 1) {
        const matchedItem = matched[0];
        const matchedId = matchedItem?.id ? String(matchedItem.id).trim() : null;
        if (!matchedId) {
          matchedMissingId = true;
        } else {
          const hasInlineTransactions =
            Array.isArray(matchedItem?.transactions) &&
            matchedItem.transactions.length > 0 &&
            matchedItem.transactions.some(
              (t: any) =>
                t?.id &&
                (t?.referenceId || t?.reference) &&
                typeof t?.amount === 'number' &&
                (t?.toBin || t?.bin || t?.recipientBin) &&
                (t?.toAccountNumber || t?.accountNumberHash || t?.recipientAccountNumberHash) &&
                (t?.state || t?.status),
            );
          if (hasInlineTransactions) {
            existingPayoutData = matchedItem;
          } else {
            try {
              const detailRes = await this.payosPayoutService.getPayout(matchedId);
              if (detailRes?.data?.id) {
                existingPayoutData = detailRes.data;
              } else {
                detailMissingData = true;
              }
            } catch (detailErr: any) {
              lookupFailed = true;
              errorMessage = detailErr?.message;
              this.logger.warn(`[OutboxConsumer] Tra cứu chi tiết payout theo ID ${matchedId} thất bại: ${detailErr?.message}`);
            }
          }
        }
      } else {
        listEmpty = true;
      }
    } catch (lookupErr: any) {
      lookupFailed = true;
      errorMessage = lookupErr?.message;
      this.logger.warn(`[OutboxConsumer] Tra cứu payout theo referenceId=${refundCode} thất bại: ${lookupErr?.message}`);
    }

    return { existingPayoutData, lookupFailed, matchedMissingId, detailMissingData, listEmpty, errorMessage };
  }

  private async persistRefundDiagnostic(refundId: bigint, providerReferenceId: string | null, payoutError: string | null) {
    if (!this.prisma.depositRefund?.update) return;
    await this.prisma.depositRefund.update({
      where: { refundId },
      data: {
        ...(providerReferenceId ? { providerReferenceId } : {}),
        payoutError,
        updatedAt: new Date(),
      },
    }).catch(() => {});
  }

  async reconcilePendingDepositRefunds(limit = 20) {
    if (this.isPayoutWorkerDisabled() || !this.payosPayoutService) {
      return { checked: 0, settled: 0, failed: 0 };
    }
    const pending = await this.rentalsRepo.findPendingDepositRefundReconciliations(limit);
    let settled = 0;
    let failed = 0;
    for (const refund of pending) {
      const ref = refund.providerReferenceId?.trim();
      try {
        let payoutData: any = null;
        if (ref) {
          const res = await this.payosPayoutService.getPayout(ref);
          if (!res || res.code !== '00' || !res.data) continue;
          payoutData = res.data;
        } else {
          const lookup = await this.lookupPayosPayoutByRefundCode(refund.refundCode);
          if (lookup.existingPayoutData?.id) {
            payoutData = lookup.existingPayoutData;
            await this.persistRefundDiagnostic(refund.refundId, String(payoutData.id), null);
          } else {
            const existingErr = typeof (refund as any).payoutError === 'string' ? (refund as any).payoutError : '';
            const hasDispatchLock = existingErr.startsWith(DISPATCH_ATTEMPTED_MARKER);
            if (!hasDispatchLock) {
              const diagMsg = lookup.lookupFailed
                ? `PAYOS_LOOKUP_RETRY: ${lookup.errorMessage || 'Lỗi kết nối PayOS'} (${new Date().toISOString()})`
                : lookup.listEmpty
                  ? `PAYOS_NOT_FOUND_NO_DISPATCH: Chưa phát sinh lệnh chi cho ${refund.refundCode} (${new Date().toISOString()})`
                  : `PAYOS_RECONCILE_PENDING: Chưa đủ dữ liệu định danh PayOS (${new Date().toISOString()})`;
              await this.persistRefundDiagnostic(refund.refundId, null, diagMsg);
            }
            continue;
          }
        }

        const effectiveRefund = payoutData.id && !ref ? { ...refund, providerReferenceId: String(payoutData.id) } : refund;
        const ok = verifyDepositRefundPayoutEvidence(payoutData, effectiveRefund);
        if (ok.isVerified) {
          await this.rentalsRepo.confirmDepositRefundPayoutTx(refund.refundId, ok.providerRef);
          settled++;
          continue;
        }
        const rejected = verifyDepositRefundPayoutRejectionEvidence(payoutData, effectiveRefund);
        if (rejected.isVerified) {
          await this.rentalsRepo.failDepositRefundPayoutTx(refund.refundId, rejected.reason || 'PAYOUT_REJECTED');
          failed++;
        } else if (ok.reason) {
          await this.persistRefundDiagnostic(refund.refundId, null, `PAYOS_RECONCILE_WAIT: ${ok.reason}`);
        }
      } catch (err: any) {
        this.logger.warn(`[OutboxConsumer] Reconcile deposit refund #${refund.refundId} failed: ${err?.message}`);
      }
    }
    return { checked: pending.length, settled, failed };
  }

  /**
   * Claim and process pending outbox events with row locking (SKIP LOCKED), exponential backoff, and DLQ
   * R06: Hỗ trợ lease recovery (locked_until) và claim_token để phục hồi lease hết hạn
   */
  async processPendingEvents(batchSize: number = 10) {
    const clampedBatchSize = Math.max(1, Math.min(100, Number(batchSize) || 10));
    const results = {
      processed: 0,
      failed: 0,
      dlqMoved: 0,
    };

    const claimToken = crypto.randomUUID();
    const isPayoutWorkerDisabled =
      process.env.PAYOS_PAYOUT_WORKER_ENABLED === 'false' ||
      process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER === 'true';
    const excludedEventTypes = isPayoutWorkerDisabled
      ? ['PAYMENT_REFUND_PAYOUT', 'STORE_WITHDRAWAL_PAYOUT', 'DEPOSIT_REFUND_APPROVED']
      : ['PAYMENT_REFUND_PAYOUT', 'STORE_WITHDRAWAL_PAYOUT'];

    // 1. Claim pending events hoặc lease đã hết hạn bằng SELECT FOR UPDATE SKIP LOCKED
    const events = await this.prisma.$transaction(async (tx) => {
      const pending = await tx.$queryRawUnsafe<any[]>(
        `SELECT id, event_type, payload, attempts, status, error 
         FROM outbox_events 
         WHERE NOT (event_type = ANY($2::text[]))
           AND (status = 'PENDING' OR (status = 'PROCESSING' AND locked_until < NOW()))
           AND next_attempt_at <= NOW() 
         ORDER BY id ASC 
         LIMIT $1 
         FOR UPDATE SKIP LOCKED`,
        clampedBatchSize,
        excludedEventTypes,
      );

      if (pending && pending.length > 0) {
        const ids = pending.map((e) => e.id);
        await tx.$executeRawUnsafe(
          `UPDATE outbox_events 
           SET status = 'PROCESSING', 
               claim_token = $1, 
               locked_until = NOW() + INTERVAL '5 minutes', 
               attempts = attempts + 1, 
               updated_at = NOW() 
           WHERE id = ANY($2::bigint[])`,
          claimToken,
          ids,
        );
        return pending.map((e) => ({ ...e, claimToken }));
      }

      return [];
    });

    if (!events || events.length === 0) {
      return results;
    }

    for (const event of events) {
      try {
        await this.handleSingleEvent(event);
        if (this.cacheService) {
          const payload = event.payload || {};
          const rentalId = payload.rentalId ?? (['RENTAL_INITIAL', 'RENTAL_EXTENSION'].includes(payload.purpose) ? payload.targetId : null);
          if (rentalId && /^[1-9]\d*$/.test(String(rentalId))) {
            try {
              const rental = await this.prisma.buttonRental.findUnique({ where: { rentalId: BigInt(rentalId) }, include: { customer: true } });
              await invalidateRentalMutationCaches(this.cacheService, rental?.customer?.userId, [rental?.fulfillmentStoreId]);
            } catch { /* Event business effects already completed; cache cannot trigger another payout. */ }
          }
        }
        // Mark COMPLETED với điều kiện claimToken hợp lệ
        const updateRes = await this.prisma.outboxEvent.updateMany({
          where: { id: event.id, claimToken: event.claimToken },
          data: {
            status: 'COMPLETED',
            processedAt: new Date(),
            lockedUntil: null,
          },
        });
        if (updateRes.count === 0) {
          this.logger.warn(`[OutboxConsumer] Lost claim token for event #${event.id}, aborting completion.`);
          continue;
        }
        results.processed++;
      } catch (err: any) {
        this.logger.error(`[OutboxConsumer] Event #${event.id} (${event.event_type}) failed: ${err.message}`);
        results.failed++;

        const isTransientPreDispatch =
          err instanceof PayOSPayoutPreDispatchException &&
          /(429|TOO_MANY_REQUESTS|BALANCE_NOT_ENOUGH|INSUFFICIENT)/i.test(err.message || '');

        const currentAttempts = isTransientPreDispatch
          ? Number(event.attempts)
          : Number(event.attempts) + 1;
        if (!isTransientPreDispatch && currentAttempts >= 3) {
          // Move to DeadLetterJob (DLQ)
          await this.prisma.$transaction(async (tx) => {
            const updateRes = await tx.outboxEvent.updateMany({
              where: { id: event.id, claimToken: event.claimToken },
              data: {
                status: 'FAILED',
                error: err.message,
                lockedUntil: null,
              },
            });
            if (updateRes.count === 0) {
              this.logger.warn(`[OutboxConsumer] Lost claim token for event #${event.id} during DLQ transition, aborting.`);
              return;
            }

            await tx.deadLetterJob.create({
              data: {
                queueName: 'outbox_events',
                jobName: event.event_type,
                payload: {
                  originalEventId: event.id.toString(),
                  data: typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload,
                } as any,
                attemptsMade: currentAttempts,
                maxAttempts: 3,
                failedReason: err.message,
                stacktrace: [err.stack || ''],
                status: 'DEAD',
              },
            });
          });
          results.dlqMoved++;
        } else {
          // Exponential backoff retry: 5s * 2^attempts
          const backoffSeconds = 5 * Math.pow(2, currentAttempts);
          const nextAttemptAt = new Date(Date.now() + backoffSeconds * 1000);
          const updateRes = await this.prisma.outboxEvent.updateMany({
            where: { id: event.id, claimToken: event.claimToken },
            data: {
              status: 'PENDING',
              attempts: currentAttempts,
              error: err.message,
              nextAttemptAt,
              lockedUntil: null,
            },
          });
          if (updateRes.count === 0) {
            this.logger.warn(`[OutboxConsumer] Lost claim token on retry for event #${event.id}`);
          }
        }
      }
    }

    return results;
  }

  private async handleSingleEvent(event: any) {
    const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;

    switch (event.event_type) {
      case 'DEPOSIT_REFUND_APPROVED': {
        const refundId = BigInt(payload.refundId);

        // P2 Invariant Guard (rentals/outbox-deposit-refund-payout-no-state-guard):
        // Lock row FOR UPDATE and enforce status is PENDING_PAYOUT and providerReferenceId is null
        const lockedRefund = await this.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRawUnsafe<any[]>(
            `SELECT refund_id, status, provider_reference_id, payout_error, refund_code, amount,
                    recipient_bin, recipient_account_number_encrypted,
                    recipient_account_number_hash, recipient_account_holder_name,
                    recipient_account_number_masked
             FROM deposit_refunds
             WHERE refund_id = $1
             FOR UPDATE`,
            refundId,
          );
          return rows?.[0] || null;
        });

        if (!lockedRefund) {
          throw new Error(`Refund #${refundId} not found`);
        }

        if (lockedRefund.status === 'REFUNDED') {
          this.logger.log(`[OutboxConsumer] Refund #${refundId} đã ở trạng thái REFUNDED. Bỏ qua payout lặp lại.`);
          break;
        }

        if (lockedRefund.status !== 'PENDING_PAYOUT') {
          this.logger.warn(`[OutboxConsumer] Refund #${refundId} đang ở trạng thái ${lockedRefund.status} (không phải PENDING_PAYOUT). Bỏ qua payout.`);
          break;
        }

        if (lockedRefund.provider_reference_id) {
          this.logger.warn(`[OutboxConsumer] Refund #${refundId} đã có provider_reference_id=${lockedRefund.provider_reference_id}. Bỏ qua tạo payout mới để tránh double-payout.`);
          break;
        }

        // 1. Kiểm tra yêu cầu hoàn cọc và snapshot bất biến đã được chốt khi Admin duyệt
        const refund = await this.prisma.depositRefund.findUnique({
          where: { refundId },
          include: {
            bankAccount: true,
            customer: true,
          },
        });

        if (!refund) {
          throw new Error(`Refund #${refundId} not found`);
        }

        // P0 Invariant: Chỉ payout khi ĐỦ TOÀN BỘ 5 trường snapshot bất biến được admin chốt lúc duyệt
        // TUYỆT ĐỐI không fallback sang CustomerBankAccount tại thời điểm payout
        const toBin = (refund as any).recipientBin;
        const encAccount = (refund as any).recipientAccountNumberEncrypted;
        const accountHash = (refund as any).recipientAccountNumberHash;
        const accountHolderName = (refund as any).recipientAccountHolderName;
        const accountMasked = (refund as any).recipientAccountNumberMasked;

        if (!toBin || !encAccount || !accountHash || !accountHolderName || !accountMasked) {
          this.logger.error(
            `[OutboxConsumer] Yêu cầu hoàn cọc #${refundId} thiếu snapshot tài khoản nhận bất biến (BIN/enc/hash/holder/masked). ` +
            `Tuyệt đối không fallback sang CustomerBankAccount tại thời điểm payout. Giữ PENDING_PAYOUT và giữ cọc dự phòng để đối soát thủ công.`,
          );
          throw new Error(`Yêu cầu hoàn cọc #${refundId} thiếu snapshot tài khoản nhận bất biến hợp lệ. Giữ PENDING_PAYOUT.`);
        }

        // 2. Giải mã số tài khoản ngân hàng từ snapshot: TUYỆT ĐỐI không dùng fallback số masked hoặc số mặc định!
        let toAccountNumber = '';
        try {
          toAccountNumber = CryptoVaultUtil.decryptAccountNumber(encAccount);
        } catch (err: any) {
          this.logger.error(`[OutboxConsumer] Không thể giải mã số tài khoản snapshot của refund #${refundId}: ${err.message}. Giữ PENDING_PAYOUT.`);
          throw new Error(`Không thể giải mã số tài khoản ngân hàng yêu cầu #${refundId}: ${err.message}. Chuyển sang đối soát thủ công.`);
        }

        if (!toAccountNumber || toAccountNumber.includes('*') || toAccountNumber.length < 5) {
          throw new Error(`Số tài khoản ngân hàng yêu cầu #${refundId} sau khi giải mã không hợp lệ`);
        }

        // Kiểm tra đối sánh SHA-256 hash của số tài khoản giải mã với snapshot recipientAccountNumberHash (hỗ trợ cả chuẩn SHA256 và HMAC legacy)
        const verifyDecryptedHash = CryptoVaultUtil.computeDeterministicAccountHash(toAccountNumber);
        const verifyLegacyHmacHash = CryptoVaultUtil.hashAccountNumber(toAccountNumber);
        if (verifyDecryptedHash !== accountHash && verifyLegacyHmacHash !== accountHash) {
          this.logger.error(`[OutboxConsumer] Hash của số tài khoản giải mã không khớp với snapshot recipientAccountNumberHash trên refund #${refundId}!`);
          throw new Error(`Snapshot tài khoản ngân hàng của yêu cầu #${refundId} bị sai lệch hash. Giữ PENDING_PAYOUT.`);
        }

        const payoutPayload = {
          referenceId: refund.refundCode,
          amount: Math.round(Number(refund.amount)),
          description: ('Hoan coc ' + refund.refundCode).slice(0, 25),
          toBin: toBin.trim(),
          toAccountNumber,
        };

        if (!this.payosPayoutService) {
          throw new Error('Dịch vụ chi hộ PayOSPayoutService chưa sẵn sàng');
        }

        // NV-16 Invariant: Phân biệt rõ 3 trạng thái:
        // 1. CHƯA TỪNG GỬI (Never sent): chưa có providerReferenceId, chưa từng chạm bước createPayout (không có PAYOS_DISPATCH_ATTEMPTED:).
        // 2. ĐÃ TÌM THẤY LỆNH (Found existing payout order): existingPayoutData hợp lệ có data.id -> dùng lại bằng chứng, không gọi createPayout.
        // 3. CHƯA XÁC ĐỊNH KẾT QUẢ LẦN GỬI TRƯỚC (Indeterminate prior dispatch):
        //    - Đã ghi dấu PAYOS_DISPATCH_ATTEMPTED: trước khi gọi createPayout nhưng timeout/crash chưa nhận data.id, HOẶC
        //    - Đã có providerReferenceId nhưng tra cứu thất bại/thiếu dữ liệu, HOẶC
        //    - Tra cứu PayOS theo refundCode bị lỗi (không thể chắc chắn PayOS có hay không).
        //    -> Tuyệt đối không gọi createPayout trùng lặp! Nhưng nếu lỗi xảy ra ở bước lookup trước khi createPayout từng chạy -> retry an toàn!
        let existingPayoutData: any = null;
        let lookupFailed = false;
        let matchedMissingId = false;
        let detailMissingData = false;
        let listEmpty = false;
        let lookupErrMsg: string | undefined;

        const hasStoredProviderRef = Boolean(refund.providerReferenceId || lockedRefund.provider_reference_id);
        const storedProviderRef = (refund.providerReferenceId || lockedRefund.provider_reference_id)?.toString().trim();

        if (storedProviderRef) {
          try {
            const pRes = await this.payosPayoutService.getPayout(storedProviderRef);
            if (pRes?.data?.id) {
              existingPayoutData = pRes.data;
            } else {
              detailMissingData = true;
            }
          } catch (lookupErr: any) {
            lookupFailed = true;
            lookupErrMsg = lookupErr?.message;
            this.logger.warn(`[OutboxConsumer] Tra cứu payout theo providerReferenceId ${storedProviderRef} thất bại: ${lookupErr?.message}`);
          }
        }

        if (!existingPayoutData && refund.refundCode) {
          const lookup = await this.lookupPayosPayoutByRefundCode(refund.refundCode);
          existingPayoutData = lookup.existingPayoutData;
          lookupFailed = lookupFailed || lookup.lookupFailed;
          matchedMissingId = matchedMissingId || lookup.matchedMissingId;
          detailMissingData = detailMissingData || lookup.detailMissingData;
          listEmpty = lookup.listEmpty;
          lookupErrMsg = lookupErrMsg || lookup.errorMessage;
        }

        const previousAttempts = Number(event.attempts ?? 0);
        const isCrashRecovery = event.status === 'PROCESSING';
        const storedErrStr = String(lockedRefund.payout_error || (refund as any).payoutError || '');
        const hasPriorDispatchMarker = storedErrStr.startsWith(DISPATCH_ATTEMPTED_MARKER);
        const hadPriorDispatchAttempt = hasStoredProviderRef || isCrashRecovery || hasPriorDispatchMarker;

        const canCreate =
          !hadPriorDispatchAttempt &&
          listEmpty &&
          !lookupFailed &&
          !matchedMissingId &&
          !detailMissingData;

        // Nếu chưa có bằng chứng hoàn tất và không đủ điều kiện khởi tạo mới -> Chặn tuyệt đối!
        if (!existingPayoutData && !canCreate) {
          const recoveryPrefix = hadPriorDispatchAttempt
            ? `đã từng phát sinh dấu hiệu gửi/phục hồi (attempts=${previousAttempts}, status=${event.status}) nhưng `
            : `lỗi trước bước gửi lệnh chi (attempts=${previousAttempts}) và `;
          let indeterminateReason = '';
          if (lookupFailed) {
            indeterminateReason = `tra cứu trạng thái trên PayOS thất bại (${lookupErrMsg || 'lỗi kết nối'})`;
          } else if (hasStoredProviderRef) {
            indeterminateReason = `đã có providerReferenceId (${storedProviderRef}) nhưng không lấy được chi tiết hợp lệ`;
          } else if (matchedMissingId) {
            indeterminateReason = 'tìm thấy payout theo mã tham chiếu nhưng kết quả thiếu id kỹ thuật từ cổng';
          } else if (detailMissingData) {
            indeterminateReason = 'tìm thấy payout nhưng phản hồi chi tiết thiếu dữ liệu hợp lệ';
          } else if (listEmpty) {
            indeterminateReason = 'chưa có bằng chứng chi trả được xác nhận trên PayOS (danh sách rỗng)';
          } else {
            indeterminateReason = 'chưa đủ điều kiện an toàn để khởi tạo payout mới';
          }

          if (!hasPriorDispatchMarker) {
            await this.persistRefundDiagnostic(
              refundId,
              null,
              `PRE_DISPATCH_HOLD: ${indeterminateReason} (${new Date().toISOString()})`,
            );
          }

          const prevErr = event.error ? ` [Lỗi lần trước: ${event.error}]` : '';
          throw new Error(
            `Yêu cầu hoàn cọc #${refundId} chưa đủ bằng chứng để tạo payout mới: ${recoveryPrefix}${indeterminateReason}.${prevErr} Giữ trạng thái để đối soát, không dispatch mới.`,
          );
        }

        let payoutResult: any = null;
        if (existingPayoutData) {
          this.logger.log(`[OutboxConsumer] Đã tìm thấy payout có sẵn trên PayOS cho refund #${refundId} (id: ${existingPayoutData.id}). Sử dụng bằng chứng cũ, tránh gọi createPayout trùng lặp.`);
          payoutResult = { data: existingPayoutData };
        } else {
          await this.persistRefundDiagnostic(
            refundId,
            null,
            `${DISPATCH_ATTEMPTED_MARKER}${new Date().toISOString()}`,
          );
          try {
            payoutResult = await this.payosPayoutService.createPayout(payoutPayload);
          } catch (dispatchErr: any) {
            if (dispatchErr instanceof PayOSPayoutPreDispatchException) {
              await this.persistRefundDiagnostic(
                refundId,
                null,
                `PRE_DISPATCH_REJECTED: ${dispatchErr.message} (${new Date().toISOString()})`,
              );
            }
            throw dispatchErr;
          }
        }
        const payoutId = payoutResult?.data?.id;

        if (!payoutId) {
          this.logger.warn(`[OutboxConsumer] PayOS không trả về mã payout ID thật (data.id) cho refund #${refundId}. Giữ dấu vết dispatch để đối soát theo ${refund.refundCode}.`);
          throw new Error(`PayOS không trả về mã payout ID thật (data.id) cho yêu cầu hoàn cọc #${refundId}. Cần đối soát qua reconciler/DLQ theo mã ${refund.refundCode}.`);
        }

        await this.persistRefundDiagnostic(refundId, String(payoutId), null);

        // R02 FIX: Dùng shared verifier chặt chẽ, TUYỆT ĐỐI không fallback số tiền hay bỏ qua đối soát
        const verification = verifyDepositRefundPayoutEvidence(payoutResult?.data, {
          ...refund,
          providerReferenceId: String(payoutId),
        });
        if (verification.isVerified) {
          await this.rentalsRepo.confirmDepositRefundPayoutTx(refundId, verification.providerRef);
        } else {
          const rejection = verifyDepositRefundPayoutRejectionEvidence(payoutResult?.data, {
            ...refund,
            providerReferenceId: String(payoutId),
          });
          if (rejection.isVerified) {
            this.logger.warn(`[OutboxConsumer] Payout #${refundId} bị PayOS từ chối dứt điểm (${rejection.reason}). Hoàn tác refund_reserved_amount.`);
            await this.rentalsRepo.failDepositRefundPayoutTx(refundId, rejection.reason || 'PAYOUT_REJECTED');
          } else {
            this.logger.log(`[OutboxConsumer] Payout #${refundId} chưa đủ bằng chứng chi tiết (${verification.reason}). Giữ PENDING_PAYOUT.`);
          }
        }
        break;
      }

      case 'DEPOSIT_REFUND_COMPLETED': {
        const refundId = BigInt(payload.refundId);
        const refund = await this.prisma.depositRefund.findUnique({
          where: { refundId },
          include: {
            customer: true,
            rental: {
              include: {
                fulfillmentStore: { select: { storeId: true, name: true, ownerUserId: true } },
              },
            },
          },
        });
        const amountNum = Number(refund?.amount || payload.amount || 0);
        const rentalCode = refund?.rental?.rentalCode || undefined;

        if (refund?.customer?.userId) {
          await this.notificationsService.dispatchRentalEventNotification({
            eventType: 'DEPOSIT_REFUND_COMPLETED',
            userId: refund.customer.userId,
            rentalCode,
            amount: amountNum,
            eventId: event.id,
            channel: 'IN_APP',
          });
        }
        const ownerUserId = refund?.rental?.fulfillmentStore?.ownerUserId;
        if (ownerUserId) {
          await this.notificationsService.createAndDispatchNotification({
            userId: ownerUserId,
            type: 'DEPOSIT_REFUND_COMPLETED',
            title: 'Đã hoàn tất chi tiền hoàn cọc cho khách',
            body: `Khoản hoàn cọc ${amountNum.toLocaleString('vi-VN')}đ cho hợp đồng ${rentalCode || `#${refund?.rentalId || ''}`} đã chuyển khoản PayOS thành công (REFUNDED).`,
            data: {
              referenceType: 'RENTAL',
              referenceId: refund?.rentalId ? refund.rentalId.toString() : null,
              rentalId: refund?.rentalId ? refund.rentalId.toString() : null,
              rentalCode: rentalCode || null,
              refundId: refundId.toString(),
              refundStatus: 'REFUNDED',
              paymentStatus: 'REFUNDED',
              amount: amountNum,
              channel: 'IN_APP',
            },
            idempotencyKey: `notif:${event.id}:${ownerUserId.toString()}:IN_APP`,
          });
        }

        if (this.cacheService && (refund?.customer?.userId || refund?.rental?.fulfillmentStoreId)) {
          await invalidateRentalMutationCaches(
            this.cacheService,
            refund?.customer?.userId,
            [refund?.rental?.fulfillmentStoreId],
          ).catch(() => {});
        }

        const wsPayload = {
          eventId: `deposit-refund-completed-${refundId.toString()}`,
          rentalId: refund?.rentalId ? refund.rentalId.toString() : null,
          rentalCode: rentalCode || null,
          refundId: refundId.toString(),
          storeId: refund?.rental?.fulfillmentStoreId ? refund.rental.fulfillmentStoreId.toString() : null,
          status: 'REFUNDED',
          refundStatus: 'REFUNDED',
          paymentStatus: 'REFUNDED',
          amount: amountNum,
          occurredAt: new Date().toISOString(),
        };
        if (refund?.customerId) {
          this.eventsGateway?.emitToCustomer?.(refund.customerId.toString(), 'RENTAL_REFUNDED', wsPayload);
        }
        if (refund?.rental?.fulfillmentStoreId) {
          this.eventsGateway?.emitToStore?.(refund.rental.fulfillmentStoreId.toString(), 'RENTAL_REFUNDED', wsPayload);
        }
        this.eventsGateway?.emitToAdmin?.('RENTAL_REFUNDED', wsPayload);
        this.eventsGateway?.emitToSystemStaff?.('RENTAL_REFUNDED', wsPayload);
        break;
      }

      case 'RENTAL_CANCELLED': {
        const rentalIdStr = payload.rentalId != null ? String(payload.rentalId) : '';
        const eventKey = payload.eventId || `rental-cancelled-${rentalIdStr || event.id}`;
        const refundAmount = Number(payload.refundAmount || 0);
        const rental = rentalIdStr && /^\d+$/.test(rentalIdStr)
          ? await this.prisma.buttonRental.findUnique({
              where: { rentalId: BigInt(rentalIdStr) },
              include: {
                customer: true,
                fulfillmentStore: { select: { storeId: true, name: true, ownerUserId: true } },
              },
            })
          : null;

        const rentalCode = rental?.rentalCode || payload.rentalCode || rentalIdStr;
        const customerUserId = rental?.customer?.userId || (payload.customerUserId ? BigInt(payload.customerUserId) : null);
        const ownerUserId = rental?.fulfillmentStore?.ownerUserId || (payload.storeOwnerUserId ? BigInt(payload.storeOwnerUserId) : null);
        const storeIdStr = rental?.fulfillmentStoreId
          ? rental.fulfillmentStoreId.toString()
          : payload.storeId != null
            ? String(payload.storeId)
            : null;

        if (customerUserId && refundAmount > 0) {
          await this.notificationsService.dispatchRentalEventNotification({
            eventType: 'RENTAL_CANCELLED',
            userId: customerUserId,
            rentalCode,
            amount: refundAmount,
            eventId: eventKey,
            channel: 'IN_APP',
          });
        } else if (customerUserId) {
          await this.notificationsService.createAndDispatchNotification({
            userId: customerUserId,
            type: 'RENTAL_CANCELLED',
            title: 'Đã hủy đăng ký thuê nút',
            body: `Hợp đồng thuê ${rentalCode} (chưa thanh toán) đã được hủy.`,
            data: {
              referenceType: 'RENTAL',
              referenceId: rentalIdStr || null,
              rentalId: rentalIdStr || null,
              rentalCode,
              refundAmount: 0,
              refundStatus: null,
              channel: 'IN_APP',
            },
            idempotencyKey: `notif:${eventKey}:${customerUserId.toString()}:IN_APP`,
          });
        }

        if (ownerUserId) {
          await this.notificationsService.createAndDispatchNotification({
            userId: ownerUserId,
            type: 'RENTAL_CANCELLED',
            title: refundAmount > 0
              ? 'Khách hủy đơn thuê đã thanh toán — Cần hoàn tiền cọc'
              : 'Khách hủy đơn đăng ký thuê nút (chưa thanh toán)',
            body: refundAmount > 0
              ? `Hợp đồng ${rentalCode} đã bị hủy trước bàn giao. Khoản cần hoàn cọc: ${refundAmount.toLocaleString('vi-VN')}đ.`
              : `Hợp đồng ${rentalCode} đã bị hủy trước khi thanh toán; không phát sinh hoàn tiền.`,
            data: {
              referenceType: 'RENTAL',
              referenceId: rentalIdStr || null,
              rentalId: rentalIdStr || null,
              rentalCode,
              storeId: storeIdStr,
              refundId: payload.refundId ? String(payload.refundId) : null,
              refundAmount,
              refundStatus: payload.refundStatus ?? null,
              channel: 'IN_APP',
            },
            idempotencyKey: `notif:${eventKey}:${ownerUserId.toString()}:IN_APP`,
          });
        }
        if (storeIdStr) {
          this.eventsGateway?.emitToStore?.(storeIdStr, 'RENTAL_CANCELLED', { rentalId: rentalIdStr, rentalCode, storeId: storeIdStr, refundAmount });
        }
        if (rental?.customerId) {
          this.eventsGateway?.emitToCustomer?.(rental.customerId.toString(), 'RENTAL_CANCELLED', { rentalId: rentalIdStr, rentalCode, storeId: storeIdStr, refundAmount });
        }
        this.eventsGateway?.emitToAdmin?.('RENTAL_CANCELLED', { rentalId: rentalIdStr, rentalCode, storeId: storeIdStr, refundAmount });
        break;
      }

      case 'BILLING_CHARGE_SETTLED': {
        if (payload.purpose === 'RENTAL_INITIAL' || payload.purpose === 'RENTAL_EXTENSION') {
          const rental = await this.prisma.buttonRental.findUnique({
            where: { rentalId: BigInt(payload.targetId) },
            include: { customer: true, fulfillmentStore: true },
          });
          if (rental?.customer?.userId) {
            await this.notificationsService.dispatchRentalEventNotification({
              eventType: 'PAYMENT_RECEIVED',
              userId: rental.customer.userId,
              rentalCode: rental.rentalCode,
              amount: payload.totalAmount,
              eventId: event.id,
              channel: 'IN_APP',
            });
          }
          if (rental?.fulfillmentStore?.ownerUserId && payload.purpose === 'RENTAL_INITIAL') {
            await this.notificationsService.dispatchRentalEventNotification({
              eventType: 'RENTAL_PAYMENT_CONFIRMED',
              userId: rental.fulfillmentStore.ownerUserId,
              rentalCode: rental.rentalCode,
              amount: payload.totalAmount,
              eventId: event.id,
              channel: 'IN_APP',
            });
          }
          if (rental?.customerId) {
            this.eventsGateway?.emitToCustomer?.(rental.customerId.toString(), 'RENTAL_PAYMENT_CONFIRMED', {
              rentalId: rental.rentalId.toString(),
              rentalCode: rental.rentalCode,
              purpose: payload.purpose,
              amount: payload.totalAmount,
            });
          }
          if (rental?.fulfillmentStoreId) {
            this.eventsGateway?.emitToStore?.(rental.fulfillmentStoreId.toString(), 'RENTAL_PAYMENT_CONFIRMED', {
              rentalId: rental.rentalId.toString(),
              rentalCode: rental.rentalCode,
              purpose: payload.purpose,
              amount: payload.totalAmount,
            });
          }
          this.eventsGateway?.emitToAdmin?.('RENTAL_PAYMENT_CONFIRMED', {
            rentalId: rental?.rentalId?.toString(),
            purpose: payload.purpose,
            amount: payload.totalAmount,
          });
        }
        break;
      }

      case 'RENTAL_EXPIRED': {
        const rentalId = BigInt(payload.rentalId);
        const rental = await this.prisma.buttonRental.findUnique({
          where: { rentalId },
          include: { customer: true },
        });
        if (rental?.customer?.userId) {
          await this.notificationsService.dispatchRentalEventNotification({
            eventType: 'RENTAL_EXPIRED',
            userId: rental.customer.userId,
            rentalCode: rental.rentalCode,
            eventId: event.id,
            channel: 'IN_APP',
          });
        }
        if (rental?.customerId) {
          this.eventsGateway?.emitToCustomer?.(rental.customerId.toString(), 'RENTAL_EXPIRED', {
            rentalId: rental.rentalId.toString(),
            rentalCode: rental.rentalCode,
          });
        }
        this.eventsGateway?.emitToAdmin?.('RENTAL_EXPIRED', { rentalId: rentalId.toString(), rentalCode: rental?.rentalCode });
        break;
      }

      case 'RENTAL_RETURN_REQUESTED': {
        const rentalId = payload.rentalId != null && /^\d+$/.test(String(payload.rentalId))
          ? BigInt(payload.rentalId)
          : null;
        const storeIdStr = payload.storeId;
        const rental = rentalId
          ? await this.prisma.buttonRental.findUnique({
              where: { rentalId },
              include: { customer: true, fulfillmentStore: true },
            })
          : null;

        // 1. Gửi thông báo tới cửa hàng nhận trả (Store Owner)
        const targetStoreId = storeIdStr ? BigInt(storeIdStr) : rental?.fulfillmentStoreId;
        if (targetStoreId) {
          const store = await this.prisma.store.findUnique({
            where: { storeId: targetStoreId },
          });
          if (store?.ownerUserId) {
            await this.notificationsService.createAndDispatchNotification({
              userId: store.ownerUserId,
              title: 'Yêu cầu trả nút bấm IoT mới',
              body: rental?.rentalCode
                ? `Hợp đồng #${rental.rentalCode} có yêu cầu hoàn trả thiết bị gửi tới cửa hàng ${store.name}.`
                : `Thiết bị #${payload.buttonId || ''} có yêu cầu trả nút bấm gửi tới cửa hàng ${store.name}.`,
              type: 'RENTAL_RETURN_REQUESTED',
              data: {
                referenceType: 'RETURN',
                referenceId: (payload.returnId || payload.rentalId || payload.buttonId || '').toString(),
                channel: 'IN_APP',
              },
              idempotencyKey: `notif:${event.id}:${store.ownerUserId}:IN_APP`,
            });
          }
        }

        // 2. Gửi thông báo xác nhận cho khách hàng
        if (rental?.customer?.userId) {
          await this.notificationsService.dispatchRentalEventNotification({
            eventType: 'RENTAL_RETURN_REQUESTED',
            userId: rental.customer.userId,
            rentalCode: rental.rentalCode,
            eventId: event.id,
            channel: 'IN_APP',
          });
        }
        const rrPayload = {
          rentalId: rental?.rentalId?.toString() || payload.rentalId?.toString() || null,
          returnId: payload.returnId?.toString() || null,
          buttonId: payload.buttonId?.toString() || null,
          storeId: targetStoreId?.toString() || null,
        };
        if (targetStoreId) {
          this.eventsGateway?.emitToStore?.(targetStoreId.toString(), 'RENTAL_RETURN_REQUESTED', rrPayload);
        }
        if (rental?.customerId) {
          this.eventsGateway?.emitToCustomer?.(rental.customerId.toString(), 'RENTAL_RETURN_REQUESTED', rrPayload);
        }
        this.eventsGateway?.emitToAdmin?.('RENTAL_RETURN_REQUESTED', rrPayload);
        this.eventsGateway?.emitToSystemStaff?.('RENTAL_RETURN_REQUESTED', rrPayload);
        this.eventsGateway?.emitToHardwareOps?.('RENTAL_RETURN_REQUESTED', rrPayload);
        break;
      }

      case 'STORE_SUBSCRIPTION_EXPIRED': {
        const storeIdStr = payload.storeId;
        if (storeIdStr) {
          const store = await this.prisma.store.findUnique({
            where: { storeId: BigInt(storeIdStr) },
          });
          if (store?.ownerUserId) {
            await this.notificationsService.createAndDispatchNotification({
              userId: store.ownerUserId,
              title: 'Gói duy trì gian hàng đã hết hạn',
              body: `Gói dịch vụ gian hàng của cửa hàng ${store.name} đã hết hạn. Vui lòng thanh toán phí duy trì để tiếp tục mở bán sản phẩm.`,
              type: 'STORE_SUBSCRIPTION_EXPIRED',
              data: {
                referenceType: 'STORE',
                referenceId: store.storeId.toString(),
                channel: 'IN_APP',
              },
              idempotencyKey: `notif:${event.id}:${store.ownerUserId}:IN_APP`,
            });
          }
          const subExpiredPayload = { storeId: storeIdStr.toString(), status: 'EXPIRED' };
          this.eventsGateway?.emitToStore?.(storeIdStr.toString(), 'STORE_SUBSCRIPTION_EXPIRED', subExpiredPayload);
          this.eventsGateway?.emitToAdmin?.('STORE_SUBSCRIPTION_EXPIRED', subExpiredPayload);
        }
        break;
      }

      default:
        // R06: Không âm thầm bỏ qua sự kiện nghiệp vụ chưa có handler
        this.logger.warn(`[OutboxConsumer] Unhandled event type: ${event.event_type}. Event is rejected from silent completion.`);
        throw new Error(`Unhandled event type: ${event.event_type}`);
    }
  }
}

