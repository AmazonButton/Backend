import * as crypto from 'crypto';
import { Injectable, Inject, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { runWithTransactionRetry } from '../common/utils/transaction-retry.util';
import { lockStoreWalletById } from '../store-wallet/store-wallet.lock';

@Injectable()
export class StoreSubscriptionsRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async findPlanById(planId: bigint) {
    return this.prisma.subscriptionPlan.findUnique({
      where: { planId },
    });
  }

  async countTotalPlans(): Promise<number> {
    return this.prisma.subscriptionPlan.count();
  }

  async listActivePlans() {
    return this.prisma.subscriptionPlan.findMany({
      where: { isActive: true },
      orderBy: { price: 'asc' },
    });
  }

  async findStoreSubscriptions(
    storeId: bigint,
    options: { skip: number; take: number; status?: string },
  ) {
    const where: any = { storeId };
    if (options.status) {
      where.status = options.status;
    }

    const [total, items] = await Promise.all([
      this.prisma.storeSubscription.count({ where }),
      this.prisma.storeSubscription.findMany({
        where,
        skip: options.skip,
        take: options.take,
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return { total, items };
  }

  async findStoreSubscriptionById(subscriptionId: bigint, storeId?: bigint) {
    const where: any = { subscriptionId };
    if (storeId) {
      where.storeId = storeId;
    }
    return this.prisma.storeSubscription.findFirst({
      where,
      include: { plan: true },
    });
  }

  async countStoreProducts(storeId: bigint): Promise<number> {
    return this.prisma.product.count({
      where: { storeId, status: { not: 'DELETED' } },
    });
  }

  async hasUsedTrialSubscription(
    storeId: bigint,
    dbClient: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<boolean> {
    const store = await dbClient.store.findUnique({
      where: { storeId },
      select: { ownerUserId: true },
    });

    let storeCondition: any = { storeId };
    if (store?.ownerUserId) {
      const ownerStores = await dbClient.store.findMany({
        where: { ownerUserId: store.ownerUserId },
        select: { storeId: true },
      });
      const storeIds = ownerStores.map((s) => s.storeId);
      if (storeIds.length > 0) {
        storeCondition = { storeId: { in: storeIds } };
      }
    }

    const trialSub = await dbClient.storeSubscription.findFirst({
      where: {
        ...storeCondition,
        plan: {
          OR: [
            { price: 0 },
            { planCode: { contains: 'TRIAL', mode: 'insensitive' } },
          ],
        },
      },
      select: { subscriptionId: true },
    });

    return Boolean(trialSub);
  }

  async getCurrentSubscription(storeId: bigint) {
    const now = new Date();
    // 1. Prioritize currently running subscription: startDate <= now AND endDate >= now
    const runningSub = await this.prisma.storeSubscription.findFirst({
      where: {
        storeId,
        status: 'ACTIVE',
        startDate: { lte: now },
        endDate: { gte: now },
      },
      include: { plan: true },
      orderBy: { endDate: 'desc' },
    });

    if (runningSub) {
      return runningSub;
    }

    // 2. Fallback to upcoming prepaid subscription if not yet started
    const upcomingSub = await this.prisma.storeSubscription.findFirst({
      where: {
        storeId,
        status: 'ACTIVE',
        startDate: { gt: now },
      },
      include: { plan: true },
      orderBy: { startDate: 'asc' },
    });

    if (upcomingSub) {
      return upcomingSub;
    }

    // 3. Fallback: Chỉ trả về gói gần nhất nếu nó vẫn ở trạng thái ACTIVE và chưa hết hạn
    return this.prisma.storeSubscription.findFirst({
      where: {
        storeId,
        status: 'ACTIVE',
        endDate: { gte: now },
      },
      include: { plan: true },
      orderBy: { endDate: 'desc' },
    });
  }

  async getUpcomingSubscription(storeId: bigint) {
    const now = new Date();
    return this.prisma.storeSubscription.findFirst({
      where: {
        storeId,
        status: 'ACTIVE',
        startDate: { gt: now },
      },
      include: { plan: true },
      orderBy: { startDate: 'asc' },
    });
  }

  async subscribeWithWalletAtomicTx(params: {
    storeId: bigint;
    planId: bigint;
    walletId: bigint;
    idempotencyKey?: string;
  }): Promise<any> {
    return runWithTransactionRetry(
      () =>
        this.prisma.$transaction(async (tx) => {
          // 1. Canonical Lock Order: lock store FOR UPDATE first (matching PayOS settlement & bank verification),
          //    then store_wallets row FOR UPDATE to eliminate cross-flow deadlocks & overlap races.
          const lockedStores = await tx.$queryRawUnsafe<Array<{ store_id: bigint; owner_user_id: bigint }>>(
            `SELECT store_id, owner_user_id FROM store WHERE store_id = $1 FOR UPDATE;`,
            params.storeId,
          );
          if (!lockedStores || lockedStores.length === 0) {
            throw new NotFoundException('Cửa hàng không tồn tại');
          }
          const storeRow = lockedStores[0];

          const walletRow = await lockStoreWalletById(tx, params.walletId);

          // 2. Strict Idempotency check AFTER acquiring row-level locks
          // Uses dedicated subscription_idempotency_keys table to guarantee returning the EXACT subscription
          if (params.idempotencyKey) {
            const cleanKey = params.idempotencyKey.trim();
            const requestHash = crypto
              .createHash('sha256')
              .update(`${params.storeId}:${params.planId}`)
              .digest('hex');

            const idempRecord = await tx.subscriptionIdempotencyKey.findUnique({
              where: {
                storeId_idempotencyKey: {
                  storeId: params.storeId,
                  idempotencyKey: cleanKey,
                },
              },
            });

            if (idempRecord) {
              // Detect key reuse with mismatched payloads (storeId, planId) -> 409 Conflict
              if (idempRecord.requestHash !== requestHash) {
                throw new ConflictException(
                  'IDEMPOTENCY_KEY_REUSED: Khóa idempotency đã được sử dụng với payload khác',
                );
              }

              // Return the EXACT subscription recorded for this key (never deduce via latest)
              const exactSub = await tx.storeSubscription.findUnique({
                where: { subscriptionId: idempRecord.subscriptionId },
                include: { plan: true },
              });
              if (exactSub) {
                return exactSub;
              }
            }
          }

          // 3. Lock active subscription for store (FOR UPDATE)
          const activeSubRows = await tx.$queryRawUnsafe<any[]>(
            `SELECT subscription_id, start_date, end_date FROM store_subscriptions
             WHERE store_id = $1 AND status = 'ACTIVE' AND end_date > CURRENT_TIMESTAMP
             ORDER BY end_date DESC LIMIT 1 FOR UPDATE;`,
            params.storeId,
          );
          const activeSub = activeSubRows && activeSubRows.length > 0 ? activeSubRows[0] : null;

          // 4. Fetch plan
          const plan = await tx.subscriptionPlan.findUnique({
            where: { planId: params.planId },
          });
          if (!plan || !plan.isActive) {
            throw new NotFoundException('Gói cước không tồn tại hoặc đã tạm dừng cung cấp');
          }

          // 4.1. Transactional Trial Package Restriction (1 lần duy nhất cho mỗi ownerUserId trên mọi store)
          const isTrial = Number(plan.price) === 0 || plan.planCode.toUpperCase().includes('TRIAL');
          if (isTrial) {
            // Serialize concurrent trial registrations across multiple stores owned by the same user
            // without acquiring users lock (avoiding users <-> store lock cycle with StoreCash).
            await tx.$executeRawUnsafe(
              `SELECT pg_advisory_xact_lock(hashtext('trial_sub_owner:' || $1))`,
              storeRow.owner_user_id.toString(),
            );
            const hasUsed = await this.hasUsedTrialSubscription(params.storeId, tx);
            if (hasUsed) {
              throw new BadRequestException(
                'Cửa hàng đã từng sử dụng gói dùng thử 7 ngày. Mỗi tài khoản chỉ được dùng thử 1 lần duy nhất.',
              );
            }
          }

      // 4. Financial math strictly using Prisma.Decimal
      const price = new Prisma.Decimal(plan.price);
      const currentBalance = new Prisma.Decimal(walletRow.balance);

      if (currentBalance.lessThan(price)) {
        throw new BadRequestException(
          `Số dư ví không đủ để thanh toán gói cước (${price.toString()} VND). Số dư khả dụng hiện tại: ${currentBalance.toString()} VND`,
        );
      }

      const balanceAfter = currentBalance.minus(price);

      // Update wallet balance
      await tx.$executeRawUnsafe(
        `UPDATE store_wallets SET balance = $1, updated_at = CURRENT_TIMESTAMP WHERE wallet_id = $2;`,
        balanceAfter,
        params.walletId,
      );

      // 5. Calculate start & end date without race condition
      const now = new Date();
      const startDate = activeSub && new Date(activeSub.end_date) > now ? new Date(activeSub.end_date) : now;
      const durationMs = plan.durationDays * 24 * 60 * 60 * 1000;
      const endDate = new Date(startDate.getTime() + durationMs);

      // 6. Create store_subscription
      const subscription = await tx.storeSubscription.create({
        data: {
          storeId: params.storeId,
          planId: params.planId,
          startDate,
          endDate,
          status: 'ACTIVE',
          paymentMethod: 'WALLET',
        },
        include: { plan: true },
      });

      // 7. Record exact idempotency key in dedicated table
      if (params.idempotencyKey) {
        const cleanKey = params.idempotencyKey.trim();
        const requestHash = crypto
          .createHash('sha256')
          .update(`${params.storeId}:${params.planId}`)
          .digest('hex');

        await tx.subscriptionIdempotencyKey.create({
          data: {
            storeId: params.storeId,
            idempotencyKey: cleanKey,
            requestHash,
            subscriptionId: subscription.subscriptionId,
            status: 'COMPLETED',
          },
        });
      }

      // 8. Create wallet_transaction
      const payloadHash = crypto.createHash('sha256').update(`${params.storeId}:${params.planId}`).digest('hex').slice(0, 16);
      const referenceId = params.idempotencyKey
        ? `SUB-IDEMP-${params.idempotencyKey.trim()}:${payloadHash}`
        : `SUB-${subscription.subscriptionId}`;

      await tx.walletTransaction.create({
        data: {
          walletId: params.walletId,
          amount: price.negated(),
          type: 'SUBSCRIPTION_PAYMENT',
          balanceBefore: currentBalance,
          balanceAfter,
          referenceId,
          description: `Thanh toán phí thuê gian hàng gói ${plan.planName} (${plan.durationDays} ngày)`,
        },
      });

      return subscription;
        }),
      { operationName: 'SubscribeWithWallet' },
    );
  }

  async getAdminSubscriptionsOverview(params: {
    page: number;
    pageSize: number;
    search?: string;
    filter: 'ALL' | 'SUBSCRIBED' | 'UNSUBSCRIBED';
  }) {
    const now = new Date();
    const trimmedSearch = params.search?.trim();

    const searchWhere: Prisma.StoreWhereInput = trimmedSearch
      ? {
          OR: [
            { name: { contains: trimmedSearch, mode: 'insensitive' } },
            { code: { contains: trimmedSearch, mode: 'insensitive' } },
            { email: { contains: trimmedSearch, mode: 'insensitive' } },
            { phone: { contains: trimmedSearch, mode: 'insensitive' } },
            { owner: { fullName: { contains: trimmedSearch, mode: 'insensitive' } } },
            { owner: { email: { contains: trimmedSearch, mode: 'insensitive' } } },
            { owner: { phone: { contains: trimmedSearch, mode: 'insensitive' } } },
          ],
        }
      : {};

    const activeSubSome: Prisma.StoreSubscriptionWhereInput = {
      status: 'ACTIVE',
      startDate: { lte: now },
      endDate: { gte: now },
    };

    const trialPlanWhere: Prisma.SubscriptionPlanWhereInput = {
      OR: [{ price: 0 }, { planCode: { contains: 'TRIAL', mode: 'insensitive' } }],
    };

    const [totalStores, subscribedStores, trialStores] = await Promise.all([
      this.prisma.store.count({ where: searchWhere }),
      this.prisma.store.count({
        where: { ...searchWhere, subscriptions: { some: activeSubSome } },
      }),
      this.prisma.store.count({
        where: {
          ...searchWhere,
          subscriptions: { some: { ...activeSubSome, plan: trialPlanWhere } },
        },
      }),
    ]);

    const unsubscribedStores = Math.max(0, totalStores - subscribedStores);
    const paidStores = Math.max(0, subscribedStores - trialStores);

    const listWhere: Prisma.StoreWhereInput =
      params.filter === 'SUBSCRIBED'
        ? { ...searchWhere, subscriptions: { some: activeSubSome } }
        : params.filter === 'UNSUBSCRIBED'
          ? { ...searchWhere, subscriptions: { none: activeSubSome } }
          : searchWhere;

    const totalItems =
      params.filter === 'ALL'
        ? totalStores
        : params.filter === 'SUBSCRIBED'
          ? subscribedStores
          : unsubscribedStores;

    const stores = await this.prisma.store.findMany({
      where: listWhere,
      orderBy: { storeId: 'asc' },
      skip: (params.page - 1) * params.pageSize,
      take: params.pageSize,
      include: {
        owner: {
          select: { fullName: true, email: true, phone: true },
        },
      },
    });

    const storeIds = stores.map((s) => s.storeId);
    const subscriptions =
      storeIds.length > 0
        ? await this.prisma.storeSubscription.findMany({
            where: { storeId: { in: storeIds } },
            include: { plan: true },
            orderBy: [{ endDate: 'desc' }, { startDate: 'desc' }, { subscriptionId: 'desc' }],
          })
        : [];

    const subsByStore = new Map<string, typeof subscriptions>();
    for (const sub of subscriptions) {
      const key = sub.storeId.toString();
      const arr = subsByStore.get(key);
      if (arr) {
        arr.push(sub);
      } else {
        subsByStore.set(key, [sub]);
      }
    }

    return {
      now,
      totalItems,
      summary: {
        totalStores,
        subscribedStores,
        unsubscribedStores,
        paidStores,
        trialStores,
        exemptStores: 0,
      },
      stores: stores.map((store) => ({
        store,
        subscriptions: subsByStore.get(store.storeId.toString()) || [],
      })),
    };
  }
}
