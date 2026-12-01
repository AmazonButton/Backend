import { ForbiddenException, Injectable, Inject, Optional } from '@nestjs/common';
import { AnalyticsRepository } from './analytics.repository';
import { DashboardAnalyticsQueryDto } from './dto/dashboard-analytics-query.dto';
import { buildAnalyticsDateRange } from './utils/analytics-date-range.util';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { buildCashflowDateRange, CASHFLOW_TIMEZONE_OFFSET } from '../common/cashflow/cashflow-date.util';
import { CashflowQueryDto } from '../common/cashflow/cashflow-query.dto';

@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(AnalyticsRepository) private readonly analyticsRepo: AnalyticsRepository,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
  ) { }

  private resolveStoreId(user: any, requestedStoreId?: string | number | bigint): bigint {
    const isPlatformAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user?.role);
    if (isPlatformAdmin) {
      if (!requestedStoreId && !user?.storeId) {
        throw new ForbiddenException('Vui lòng chỉ định storeId để xem phân tích dữ liệu cửa hàng');
      }
      return BigInt(requestedStoreId || user.storeId);
    }

    if (!user?.storeId) {
      throw new ForbiddenException('Tài khoản không có quyền truy cập dữ liệu thống kê của cửa hàng');
    }

    if (requestedStoreId && BigInt(requestedStoreId) !== BigInt(user.storeId)) {
      throw new ForbiddenException({
        success: false,
        code: 'ACCESS_DENIED',
        message: 'Bạn không có quyền truy cập thống kê của cửa hàng khác.',
      });
    }

    return BigInt(user.storeId);
  }

  async getDashboardAnalytics(
    storeId?: string | number | bigint,
    user?: any,
    query?: DashboardAnalyticsQueryDto,
  ) {
    const isPlatformAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user?.role);

    // Strict Tenant Isolation
    let targetStoreId: bigint | undefined = undefined;
    if (isPlatformAdmin) {
      const requested = query?.storeId || storeId;
      targetStoreId = requested ? BigInt(requested) : undefined;
    } else {
      if (!user?.storeId) {
        throw new ForbiddenException('Tài khoản không có quyền truy cập dữ liệu thống kê của cửa hàng');
      }
      if (query?.storeId && BigInt(query.storeId) !== BigInt(user.storeId)) {
        throw new ForbiddenException({
          success: false,
          code: 'ACCESS_DENIED',
          message: 'Bạn không có quyền truy cập thống kê của cửa hàng khác.',
        });
      }
      targetStoreId = BigInt(user.storeId);
    }

    const groupBy = query?.groupBy || 'day';
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, groupBy);

    const cacheKey = `dash:store:${targetStoreId || 'all'}:${query?.fromDate || 'none'}:${query?.toDate || 'none'}:${groupBy}:${query?.compareWith || 'none'}`;
    if (this.cacheService) {
      const cached = await this.cacheService.get(cacheKey);
      if (cached) return cached;
    }

    const { summary, devices, chartData } = await this.analyticsRepo.getDashboardData(
      targetStoreId,
      dateRange,
      groupBy,
    );

    const extended = typeof (this.analyticsRepo as any).getStoreExtendedData === 'function'
      ? await (this.analyticsRepo as any).getStoreExtendedData(targetStoreId, dateRange, query?.compareWith)
      : null;

    const result = {
      storeId: targetStoreId ? targetStoreId.toString() : null,
      filter: {
        fromDate: query?.fromDate || null,
        toDate: query?.toDate || null,
        groupBy,
      },
      timezone: '+07:00',
      periodBoundary: {
        from: dateRange.fromDate ? dateRange.fromDate.toISOString() : null,
        toExclusive: dateRange.toDateExclusive ? dateRange.toDateExclusive.toISOString() : null,
      },
      totalOrders: summary.totalOrders,
      totalRevenue: summary.gmv,
      activeButtons: devices.activeDevices,
      financials: {
        gmv: summary.gmv,
        realizedRevenue: summary.realizedRevenue,
        platformCommission: summary.platformCommission,
        netRevenue: summary.netRevenue,
        paidRevenue: summary.paidRevenue,
      },
      devices,
      chartData: chartData.map((point) => ({
        ...point,
        revenue: point.gmv,
      })),
      ...(extended ? {
        orders: extended.orders,
        inventory: extended.inventory,
        customers: extended.customers,
        delivery: extended.delivery,
        wallet: extended.wallet,
        alerts: extended.alerts,
        comparison: extended.comparison,
      } : {}),
    };

    if (this.cacheService) {
      await this.cacheService.set(cacheKey, result, 30);
    }

    return result;
  }

  async getDashboard(user?: any, query?: DashboardAnalyticsQueryDto) {
    return this.getDashboardAnalytics(query?.storeId, user, query);
  }

  async getOrderAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    const groupBy = query?.groupBy || 'day';
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, groupBy);
    return this.analyticsRepo.getOrderAnalytics(storeId, dateRange, groupBy);
  }

  async getProductAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, 'day');
    return this.analyticsRepo.getProductAnalytics(storeId, dateRange, {
      limit: Math.min(100, Math.max(1, Number(query?.limit) || 10)),
      categoryId: query?.categoryId && /^[1-9]\d{0,18}$/.test(String(query.categoryId)) ? BigInt(query.categoryId) : undefined,
    });
  }

  async getInventoryAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    return this.analyticsRepo.getInventoryAnalytics(storeId, {
      page: Math.max(1, Number(query?.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(query?.pageSize) || 20)),
      filter: query?.filter,
    });
  }

  async getCustomerAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, 'day');
    return this.analyticsRepo.getCustomerAnalytics(storeId, dateRange, {
      page: Math.max(1, Number(query?.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(query?.pageSize) || 20)),
    });
  }

  async getFinanceAnalytics(user: any, query?: any) {
    const allowedRoles = ['STORE_OWNER', 'STORE_MANAGER', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'];
    if (!allowedRoles.includes(user?.role)) {
      throw new ForbiddenException('Nhân viên không có quyền truy cập dữ liệu tài chính của cửa hàng');
    }
    const storeId = this.resolveStoreId(user, query?.storeId);
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, 'day');
    const finance = await this.analyticsRepo.getFinanceAnalytics(storeId, dateRange, {
      page: Math.max(1, Number(query?.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(query?.pageSize) || 20)),
    });
    return {
      ...finance,
      timezone: '+07:00',
      periodBoundary: {
        from: dateRange.fromDate ? dateRange.fromDate.toISOString() : null,
        toExclusive: dateRange.toDateExclusive ? dateRange.toDateExclusive.toISOString() : null,
      },
    };
  }

  async getOperationsAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, 'day');
    return this.analyticsRepo.getOperationsAnalytics(storeId, dateRange);
  }

  async getStaffAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    const dateRange = buildAnalyticsDateRange(query?.fromDate, query?.toDate, 'day');
    return this.analyticsRepo.getStaffAnalytics(storeId, dateRange);
  }

  async getAlertsAnalytics(user: any, query?: any) {
    const storeId = this.resolveStoreId(user, query?.storeId);
    return this.analyticsRepo.getAlertsAnalytics(storeId);
  }

  async getStoreCashflow(storeId?: string | number | bigint, user?: any, query?: CashflowQueryDto) {
    const targetStoreId = this.resolveStoreId(user, query?.storeId ?? storeId);
    const groupBy = query?.groupBy || 'month';
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, groupBy);
    const bypassCache = query?.refresh === 'true' || query?.refresh === '1';
    const cacheKey = `cashflow:store:${targetStoreId.toString()}:${query?.fromDate || 'none'}:${query?.toDate || 'none'}:${groupBy}`;

    const load = async () => {
      const data = await this.analyticsRepo.getStoreCashflowData(targetStoreId, dateRange, groupBy);
      return {
        storeId: targetStoreId.toString(),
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

  async getStoreCashflowLedger(storeId?: string | number | bigint, user?: any, query?: CashflowQueryDto) {
    const targetStoreId = this.resolveStoreId(user, query?.storeId ?? storeId);
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, 'month');
    return this.analyticsRepo.getStoreCashflowLedger(targetStoreId, dateRange, {
      page: query?.page,
      pageSize: query?.pageSize,
      type: query?.type,
    });
  }

  async getStoreCashflowWithdrawals(storeId?: string | number | bigint, user?: any, query?: CashflowQueryDto) {
    const targetStoreId = this.resolveStoreId(user, query?.storeId ?? storeId);
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, 'month');
    return this.analyticsRepo.getStoreCashflowWithdrawals(targetStoreId, dateRange, {
      page: query?.page,
      pageSize: query?.pageSize,
      status: query?.status,
    });
  }

  async getStoreCashflowStoreCash(storeId?: string | number | bigint, user?: any, query?: CashflowQueryDto) {
    const targetStoreId = this.resolveStoreId(user, query?.storeId ?? storeId);
    const dateRange = buildCashflowDateRange(query?.fromDate, query?.toDate, 'month');
    return this.analyticsRepo.getStoreCashflowStoreCash(targetStoreId, dateRange, {
      page: query?.page,
      pageSize: query?.pageSize,
    });
  }
}
