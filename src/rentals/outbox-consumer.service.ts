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

  async reconcilePendingDepositRefunds(limit = 10) {
    if (this.isPayoutWorkerDisabled() || !this.payosPayoutService) {
      return { checked: 0, settled: 0, failed: 0 };
    }
    const pending = await this.rentalsRepo.findPendingDepositRefundReconciliations(limit);
    let settled = 0;
    let failed = 0;
    for (const refund of pending) {
      const ref = refund.providerReferenceId?.trim();
      if (!ref) continue;
      try {
        const res = await this.payosPayoutService.getPayout(ref);
        if (!res || res.code !== '00' || !res.data) continue;
        const ok = verifyDepositRefundPayoutEvidence(res.data, refund);
        if (ok.isVerified) {
          await this.rentalsRepo.confirmDepositRefundPayoutTx(refund.refundId, ok.providerRef);
          settled++;
          continue;
        }
        const rejected = verifyDepositRefundPayoutRejectionEvidence(res.data, refund);
        if (rejected.isVerified) {
          await this.rentalsRepo.failDepositRefundPayoutTx(refund.refundId, rejected.reason || 'PAYOUT_REJECTED');
          failed++;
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
            `SELECT refund_id, status, provider_reference_id, refund_code, amount,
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
        // 1. CHƯA TỪNG GỬI (Never sent): attempts = 0, status != 'PROCESSING', chưa có providerReferenceId.
        // 2. ĐÃ TÌM THẤY LỆNH (Found existing payout order): existingPayoutData hợp lệ có data.id -> dùng lại bằng chứng, không gọi createPayout.
        // 3. CHƯA XÁC ĐỊNH KẾT QUẢ LẦN GỬI TRƯỚC (Indeterminate prior dispatch during retry/recovery):
        //    - Tra cứu bị lỗi mạng/API (lookupFailed), HOẶC
        //    - Đã có providerReferenceId nhưng tra cứu không lấy được data.id, HOẶC
        //    - Tìm thấy theo refundCode nhưng kết quả thiếu id kỹ thuật, HOẶC
        //    - Tìm thấy theo id nhưng getPayout detail thiếu data/id, HOẶC
        //    - Đang trong luồng phục hồi sau sự cố/crash (status === 'PROCESSING') nhưng danh sách rỗng (matched.length === 0).
        //    -> Trong tất cả trường hợp này: Ném ngoại lệ giữ trạng thái để đối soát, TUYỆT ĐỐI KHÔNG GỌI createPayout!
        let existingPayoutData: any = null;
        let lookupFailed = false;
        let matchedMissingId = false;
        let detailMissingData = false;
        let listEmpty = false;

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
            this.logger.warn(`[OutboxConsumer] Tra cứu payout theo providerReferenceId ${storedProviderRef} thất bại: ${lookupErr?.message}`);
          }
        }

        if (!existingPayoutData && refund.refundCode) {
          try {
            const listRes = await this.payosPayoutService.getPayouts({ referenceId: refund.refundCode });

            // Fail-closed: Xác thực shape danh sách hợp lệ trước.
            // Response không hợp lệ (data: null, data: {}, code != '00') phải trở thành lỗi lookup,
            // TUYỆT ĐỐI không chuẩn hóa thành danh sách rỗng [] để tránh dispatch nhầm ở lượt đầu.
            if (listRes?.code && listRes.code !== '00') {
              throw new Error(`PayOS getPayouts trả về mã lỗi: ${listRes.code} (${listRes.desc || 'Unknown'})`);
            }

            const rawList = Array.isArray(listRes?.data?.payouts)
              ? listRes.data.payouts
              : Array.isArray(listRes?.data)
                ? listRes.data
                : null;

            if (!rawList) {
              throw new Error(`Phản hồi tra cứu danh sách payout không hợp lệ hoặc thiếu mảng dữ liệu (data.payouts) từ PayOS`);
            }

            // Business reference strictly matches refundCode (no conflation with technical ID p.id)
            const matched = rawList.filter(
              (p: any) => p?.referenceId && String(p.referenceId).trim() === String(refund.refundCode).trim(),
            );
            if (matched.length > 1) {
              this.logger.error(`[OutboxConsumer] Phát hiện nhiều payout trùng mã reference ${refund.refundCode} trên PayOS`);
              throw new Error(`Phát hiện nhiều payout trùng mã tham chiếu ${refund.refundCode} trên PayOS, cần đối soát thủ công`);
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
                    this.logger.warn(`[OutboxConsumer] Tra cứu chi tiết payout theo ID ${matchedId} thất bại: ${detailErr?.message}`);
                  }
                }
              }
            } else {
              listEmpty = true;
            }
          } catch (lookupErr: any) {
            lookupFailed = true;
            this.logger.warn(`[OutboxConsumer] Không thể tra cứu payout trước cho refund #${refundId}: ${lookupErr?.message}`);
          }
        }

        // Item F Fix: Quyết định quyền dispatch trực tiếp một cách chặt chẽ:
        // Chỉ cho phép dispatch tạo payout mới khi và chỉ khi:
        // 1. Không phải lượt retry hoặc crash recovery (!isRetryOrCrashRecovery)
        // 2. Tra cứu trước đó trả về danh sách rỗng (listEmpty)
        // 3. Tra cứu không bị lỗi mạng/cổng (!lookupFailed)
        // 4. Không có kết quả nào thiếu id kỹ thuật (!matchedMissingId)
        // 5. Không có query chi tiết nào bị rỗng (!detailMissingData)
        const previousAttempts = Number(event.attempts ?? 0);
        const isCrashRecovery = event.status === 'PROCESSING';
        const isRetry = previousAttempts > 0;
        const isRetryOrCrashRecovery = isRetry || isCrashRecovery || hasStoredProviderRef;

        const canCreate =
          !isRetryOrCrashRecovery &&
          listEmpty &&
          !lookupFailed &&
          !matchedMissingId &&
          !detailMissingData;

        // Nếu chưa có bằng chứng hoàn tất và không đủ điều kiện khởi tạo mới -> Chặn tuyệt đối!
        if (!existingPayoutData && !canCreate) {
          const recoveryPrefix = isRetryOrCrashRecovery
            ? `đang trong luồng retry/recovery (attempts=${previousAttempts}, status=${event.status}) nhưng `
            : '';
          let indeterminateReason = '';
          if (lookupFailed) {
            indeterminateReason = 'tra cứu trạng thái trên PayOS thất bại hoặc gặp lỗi kết nối';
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

          const prevErr = event.error ? ` [Lỗi lần trước: ${event.error}]` : '';
          throw new Error(
            `Yêu cầu hoàn cọc #${refundId} chưa đủ bằng chứng để tạo payout mới: ${recoveryPrefix}${indeterminateReason}.${prevErr} Giữ trạng thái để đối soát, không dispatch mới.`
          );
        }

        let payoutResult: any = null;
        if (existingPayoutData) {
          this.logger.log(`[OutboxConsumer] Đã tìm thấy payout có sẵn trên PayOS cho refund #${refundId} (id: ${existingPayoutData.id}). Sử dụng bằng chứng cũ, tránh gọi createPayout trùng lặp.`);
          payoutResult = { data: existingPayoutData };
        } else {
          payoutResult = await this.payosPayoutService.createPayout(payoutPayload);
        }
        const payoutId = payoutResult?.data?.id;

        // P0 Invariant: Bắt buộc PayOS phải trả về payout ID thật (data.id).
        // Nếu không có mã payout thật: Ném ngoại lệ để Outbox event retry với idempotency key referenceId=refundCode hoặc chuyển DLQ.
        // Tuyệt đối không return thành công làm outbox event bị đánh dấu COMPLETED khi payout chưa hoàn tất!
        if (!payoutId) {
          this.logger.warn(`[OutboxConsumer] PayOS không trả về mã payout ID thật (data.id) cho refund #${refundId}. Ném ngoại lệ để retry hoặc đưa vào DLQ đối soát.`);
          throw new Error(`PayOS không trả về mã payout ID thật (data.id) cho yêu cầu hoàn cọc #${refundId}. Cần retry hoặc xử lý đối soát qua DLQ.`);
        }

        await this.prisma.depositRefund.update({
          where: { refundId },
          data: {
            providerReferenceId: String(payoutId),
            updatedAt: new Date(),
          },
        });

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
          include: { customer: true },
        });
        if (refund?.customer?.userId) {
          await this.notificationsService.dispatchRentalEventNotification({
            eventType: 'DEPOSIT_REFUND_COMPLETED',
            userId: refund.customer.userId,
            amount: Number(refund.amount),
            eventId: event.id,
            channel: 'IN_APP',
          });
        }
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
        break;
      }

      case 'RENTAL_RETURN_REQUESTED': {
        const rentalId = BigInt(payload.rentalId);
        const storeIdStr = payload.storeId;
        const rental = await this.prisma.buttonRental.findUnique({
          where: { rentalId },
          include: { customer: true, fulfillmentStore: true },
        });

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
              body: `Hợp đồng #${rental?.rentalCode || payload.rentalId} có yêu cầu hoàn trả thiết bị gửi tới cửa hàng ${store.name}.`,
              type: 'RENTAL_RETURN_REQUESTED',
              data: {
                referenceType: 'RETURN',
                referenceId: (payload.returnId || payload.rentalId).toString(),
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

