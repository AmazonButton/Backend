import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Inject, Optional } from '@nestjs/common';
import { StoreSubscriptionsRepository } from './store-subscriptions.repository';
import { StoreWalletService } from '../store-wallet/store-wallet.service';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { SubscriptionPlanResponseDto } from './dto/subscription-plan-response.dto';
import { StoreSubscriptionResponseDto } from './dto/store-subscription-response.dto';
import { AdminStoreSubscriptionsOverviewQueryDto } from './dto/admin-store-subscriptions-overview-query.dto';
import { EventsGateway } from '../websocket/events.gateway';

const ADMIN_SUB_OVERVIEW_CACHE_PREFIX = 'admin:store-subscriptions:overview:';
const ADMIN_SUB_OVERVIEW_CACHE_TTL_SEC = 30;

@Injectable()
export class StoreSubscriptionsService {
  constructor(
    @Inject(StoreSubscriptionsRepository) private readonly subscriptionsRepo: StoreSubscriptionsRepository,
    @Inject(StoreWalletService) private readonly walletService: StoreWalletService,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) {}

  async getCurrentSubscription(storeId: string | number | bigint) {
    const rawStoreId = BigInt(storeId);
    const sub = await this.subscriptionsRepo.getCurrentSubscription(rawStoreId);

    if (!sub) return null;

    const now = Date.now();
    const start = new Date(sub.startDate).getTime();
    const end = new Date(sub.endDate).getTime();
    const isUpcoming = start > now;
    const isExpired = end < now;
    const daysRemaining = isUpcoming ? 0 : Math.max(0, Math.ceil((end - now) / (1000 * 60 * 60 * 24)));

    let upcomingSubscription = null;
    if (
      !isUpcoming &&
      !isExpired &&
      typeof this.subscriptionsRepo?.getUpcomingSubscription === 'function'
    ) {
      upcomingSubscription = await this.subscriptionsRepo.getUpcomingSubscription(rawStoreId);
    }

    return {
      ...sub,
      daysRemaining,
      isUpcoming,
      isExpired,
      upcomingSubscription,
    };
  }

  async hasUsedTrialSubscription(storeId: string | number | bigint): Promise<boolean> {
    return this.subscriptionsRepo.hasUsedTrialSubscription(BigInt(storeId));
  }

  async subscribeWithWallet(
    storeId: string | number | bigint,
    planId: string | number | bigint,
    idempotencyKey?: string,
  ) {
    const rawStoreId = BigInt(storeId);
    const rawPlanId = BigInt(planId);

    const plan = await this.subscriptionsRepo.findPlanById(rawPlanId);
    if (!plan || !plan.isActive) {
      throw new NotFoundException('Gói cước không tồn tại hoặc đã tạm dừng cung cấp');
    }

    const isTrial = Number(plan.price) === 0 || plan.planCode.toUpperCase().includes('TRIAL');
    if (isTrial) {
      const hasUsed = await this.subscriptionsRepo.hasUsedTrialSubscription(rawStoreId);
      if (hasUsed) {
        throw new BadRequestException('Cửa hàng đã từng sử dụng gói dùng thử 7 ngày. Mỗi tài khoản chỉ được dùng thử 1 lần duy nhất.');
      }
    }

    const wallet = await this.walletService.getOrCreateStoreWallet(rawStoreId);

    const created = await this.subscriptionsRepo.subscribeWithWalletAtomicTx({
      storeId: rawStoreId,
      planId: rawPlanId,
      walletId: wallet.walletId,
      idempotencyKey,
    });
    await this.invalidateAdminOverviewCache();
    const subPayload = {
      storeId: rawStoreId.toString(),
      planId: rawPlanId.toString(),
      status: 'ACTIVE',
      paymentMethod: 'WALLET',
    };
    this.eventsGateway?.emitToStore?.(rawStoreId.toString(), 'STORE_SUBSCRIPTION_UPDATED', subPayload);
    this.eventsGateway?.emitToAdmin?.('STORE_SUBSCRIPTION_UPDATED', subPayload);
    this.eventsGateway?.emitToStore?.(rawStoreId.toString(), 'WALLET_UPDATED', {
      storeId: rawStoreId.toString(),
      reason: 'SUBSCRIPTION_PAYMENT',
    });
    return created;
  }

  async invalidateAdminOverviewCache(): Promise<void> {
    if (this.cacheService && typeof this.cacheService.invalidatePrefix === 'function') {
      await this.cacheService.invalidatePrefix(ADMIN_SUB_OVERVIEW_CACHE_PREFIX);
    }
  }

  private resolveRepresentativeSubscription(subscriptions: any[], now: Date) {
    if (!subscriptions || subscriptions.length === 0) return null;
    const nowMs = now.getTime();
    const activeSubs = subscriptions.filter((s) => s.status === 'ACTIVE');

    const running = activeSubs
      .filter((s) => new Date(s.startDate).getTime() <= nowMs && new Date(s.endDate).getTime() >= nowMs)
      .sort((a, b) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime());
    if (running.length > 0) return running[0];

    const upcoming = activeSubs
      .filter((s) => new Date(s.startDate).getTime() > nowMs)
      .sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
    if (upcoming.length > 0) return upcoming[0];

    const latestActive = activeSubs.sort((a, b) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime());
    if (latestActive.length > 0) return latestActive[0];

    return [...subscriptions].sort((a, b) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime())[0];
  }

  async getAdminSubscriptionsOverview(query?: AdminStoreSubscriptionsOverviewQueryDto) {
    const page = Math.max(1, Number(query?.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query?.pageSize) || 10));
    const search = query?.search?.trim() || '';
    const filter = (query?.filter || 'ALL').toUpperCase() as 'ALL' | 'SUBSCRIBED' | 'UNSUBSCRIBED';
    const bypassCache = query?.refresh === 'true' || query?.refresh === '1';

    const cacheKey = `${ADMIN_SUB_OVERVIEW_CACHE_PREFIX}p=${page}:ps=${pageSize}:f=${filter}:s=${encodeURIComponent(search.toLowerCase())}`;

    const loadOverview = async () => {
      const raw = await this.subscriptionsRepo.getAdminSubscriptionsOverview({
        page,
        pageSize,
        search,
        filter,
      });

      const now = raw.now;
      const nowMs = now.getTime();

      const items = raw.stores.map(({ store, subscriptions }) => {
        const sub = this.resolveRepresentativeSubscription(subscriptions, now);

        let subscriptionDto: any = null;
        let statusCategory: 'SUBSCRIBED' | 'UNSUBSCRIBED' = 'UNSUBSCRIBED';
        let canListProducts = false;
        let listingStatusReason = 'NO_SUBSCRIPTION';

        if (sub) {
          const startMs = new Date(sub.startDate).getTime();
          const endMs = new Date(sub.endDate).getTime();
          const isUpcoming = startMs > nowMs;
          const isExpired = endMs < nowMs;
          const isRunning = sub.status === 'ACTIVE' && !isUpcoming && !isExpired;
          const daysRemaining = isUpcoming ? 0 : Math.max(0, Math.ceil((endMs - nowMs) / (1000 * 60 * 60 * 24)));
          const planPrice = Number(sub.plan?.price ?? 0);
          const isTrial = planPrice === 0 || Boolean(sub.plan?.planCode?.toUpperCase().includes('TRIAL'));

          if (isRunning) {
            statusCategory = 'SUBSCRIBED';
            canListProducts = store.status === 'ACTIVE';
            listingStatusReason = canListProducts ? 'ACTIVE_SUBSCRIPTION' : 'STORE_INACTIVE';
          } else if (isUpcoming) {
            listingStatusReason = 'SUBSCRIPTION_UPCOMING';
          } else if (isExpired) {
            listingStatusReason = 'SUBSCRIPTION_EXPIRED';
          } else {
            listingStatusReason = 'SUBSCRIPTION_INACTIVE';
          }

          subscriptionDto = {
            subscriptionId: sub.subscriptionId.toString(),
            status: sub.status,
            startDate: new Date(sub.startDate).toISOString(),
            endDate: new Date(sub.endDate).toISOString(),
            daysRemaining,
            isUpcoming,
            isExpired,
            isTrial,
            plan: sub.plan
              ? {
                  planId: sub.plan.planId.toString(),
                  planCode: sub.plan.planCode,
                  planName: sub.plan.planName,
                  price: planPrice,
                  durationDays: sub.plan.durationDays,
                  maxProducts: sub.plan.maxProducts,
                }
              : null,
          };
        }

        return {
          storeId: store.storeId.toString(),
          storeName: store.name,
          storeCode: store.code,
          storeStatus: store.status,
          ownerName: store.owner?.fullName || null,
          email: store.email || store.owner?.email || null,
          phone: store.phone || store.owner?.phone || null,
          isGrandfathered: false,
          subscription: subscriptionDto,
          statusCategory,
          canListProducts,
          listingStatusReason,
        };
      });

      const totalPages = Math.max(1, Math.ceil(raw.totalItems / pageSize));
      return {
        data: {
          items,
          summary: raw.summary,
          asOf: now.toISOString(),
        },
        pagination: {
          page,
          pageSize,
          totalItems: raw.totalItems,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      };
    };

    if (!bypassCache && this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      return this.cacheService.getOrSet(cacheKey, ADMIN_SUB_OVERVIEW_CACHE_TTL_SEC, loadOverview);
    }
    const fresh = await loadOverview();
    if (bypassCache && this.cacheService && typeof this.cacheService.set === 'function') {
      await this.cacheService.set(cacheKey, fresh, ADMIN_SUB_OVERVIEW_CACHE_TTL_SEC);
    }
    return fresh;
  }

  async validateStoreCanListProducts(storeId: string | number | bigint): Promise<boolean> {
    const rawStoreId = BigInt(storeId);
    const currentSub = await this.getCurrentSubscription(rawStoreId);

    if (
      !currentSub ||
      currentSub.isExpired ||
      currentSub.isUpcoming ||
      currentSub.status !== 'ACTIVE' ||
      new Date(currentSub.startDate) > new Date() ||
      new Date(currentSub.endDate) < new Date()
    ) {
      throw new ForbiddenException(
        'Gian hàng đã hết hạn hoặc chưa đăng ký gói dịch vụ. Vui lòng đăng ký hoặc gia hạn gói dịch vụ để tiếp tục đăng bán sản phẩm.',
      );
    }

    // Nghiệp vụ mới: Không giới hạn số lượng sản phẩm cho từng gói, chỉ cần gói dịch vụ còn hạn hợp lệ là được đăng bán.
    return true;
  }

  async listPlans(): Promise<SubscriptionPlanResponseDto[]> {
    const plans = await this.subscriptionsRepo.listActivePlans();
    return plans.map(SubscriptionPlanResponseDto.fromEntity);
  }

  async listStoreSubscriptions(
    storeId: bigint,
    query: { page?: number; pageSize?: number; status?: string },
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const skip = (page - 1) * pageSize;

    const { total, items } = await this.subscriptionsRepo.findStoreSubscriptions(storeId, {
      skip,
      take: pageSize,
      status: query.status,
    });

    return {
      items: items.map(StoreSubscriptionResponseDto.fromEntity),
      total,
      page,
      pageSize,
    };
  }

  async getStoreSubscriptionById(
    subscriptionId: bigint,
    storeId: bigint,
  ): Promise<StoreSubscriptionResponseDto> {
    const sub = await this.subscriptionsRepo.findStoreSubscriptionById(subscriptionId, storeId);
    if (!sub) {
      throw new NotFoundException('Gói đăng ký không tồn tại hoặc không thuộc cửa hàng này');
    }
    return StoreSubscriptionResponseDto.fromEntity(sub);
  }

  async getPlanForCheckout(planId: bigint, options?: { allowFreeTrial?: boolean }) {
    const plan = await this.subscriptionsRepo.findPlanById(planId);
    if (!plan) {
      throw new NotFoundException('Không tìm thấy gói dịch vụ gian hàng');
    }
    if (!plan.isActive) {
      throw new BadRequestException('Gói dịch vụ đã tạm dừng, không thể tạo thanh toán mới');
    }
    const price = Number(plan.price);
    if (price === 0) {
      if (options?.allowFreeTrial) {
        return plan;
      }
      throw new BadRequestException('Gói dịch vụ miễn phí (0đ). Vui lòng sử dụng tính năng đăng ký trực tiếp thay vì thanh toán qua PayOS');
    }
    if (price < 2000) {
      throw new BadRequestException('Số tiền thanh toán qua PayOS tối thiểu là 2.000đ');
    }
    return plan;
  }
}
