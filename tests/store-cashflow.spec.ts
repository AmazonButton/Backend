import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import { AnalyticsController } from '../src/analytics/analytics.controller';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { buildCashflowDateRange, formatVnPeriodKey } from '../src/common/cashflow/cashflow-date.util';
import { CashflowQueryDto } from '../src/common/cashflow/cashflow-query.dto';

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`  ✔ [PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ✖ [FAIL] ${name} -> ${err?.message || err}`);
      failed++;
    }
  }

  console.log('\n================================================================');
  console.log('🧪 BATCH 1: STORE_OWNER CASHFLOW & LEDGER TDD TESTS');
  console.log('================================================================\n');

  await test('1.1 RBAC allows STORE_OWNER & platform admins, excludes STORE_MANAGER and STAFF', async () => {
    for (const method of ['getCashflow', 'getCashflowLedger', 'getCashflowWithdrawals', 'getCashflowStoreCash']) {
      const roles = Reflect.getMetadata(ROLES_KEY, (AnalyticsController.prototype as any)[method]);
      assert.deepEqual(roles, ['STORE_OWNER', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN']);
      assert.equal(roles.includes('STORE_MANAGER'), false);
      assert.equal(roles.includes('STAFF'), false);
    }
  });

  await test('1.2 DTO validates groupBy=year and VN midnight/year-end boundary helper', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const dto = await pipe.transform(
      { fromDate: '2026-12-01', toDate: '2026-12-31', groupBy: 'YEAR' },
      { type: 'query', metatype: CashflowQueryDto },
    );
    assert.equal(dto.groupBy, 'year');

    const range = buildCashflowDateRange('2026-12-01', '2026-12-31', 'year');
    assert.equal(range.fromDate?.toISOString(), '2026-11-30T17:00:00.000Z');
    assert.equal(range.toDateExclusive?.toISOString(), '2026-12-31T17:00:00.000Z');

    // 23:30 VN on Dec 31 2026 (16:30 UTC) vs 00:05 VN on Jan 1 2027 (17:05 UTC)
    assert.equal(formatVnPeriodKey(new Date('2026-12-31T16:30:00.000Z'), 'year'), '2026');
    assert.equal(formatVnPeriodKey(new Date('2026-12-31T17:05:00.000Z'), 'year'), '2027');
  });

  await test('1.3 BOLA rejects STORE_OWNER querying another storeId & isolates cache key per store', async () => {
    const cacheKeys: string[] = [];
    const repo: any = {
      getStoreCashflowData: async (storeId: bigint) => ({
        sales: {
          totalOrders: 2,
          gmv: 200000,
          deliveredOrders: 1,
          realizedRevenue: 100000,
          platformCommission: 1000,
          netRevenue: 99000,
          cancelledAmount: 50000,
          websiteRevenue: 40000,
          iotButtonRevenue: 60000,
        },
        paymentChannels: {
          payosPaidCount: 1,
          payosPaidAmount: 100000,
          payosCreditedToWalletAmount: 99000,
          payosPendingSettlementAmount: 0,
          codCollectedAmount: 0,
          codUncollectedAmount: 0,
        },
        walletCurrent: {
          availableBalance: 250000,
          frozenBalance: 50000,
        },
        walletPeriod: {
          openingBalance: 100000,
          totalCredit: 99000,
          totalDebit: 49000,
          closingBalance: 150000,
          hasOpeningBalanceHistory: true,
        },
        withdrawals: {
          requestedAmount: 50000,
          pendingAmount: 50000,
          processingAmount: 0,
          succeededAmount: 0,
          failedAmount: 0,
        },
        serviceCosts: {
          subscriptionPayosAmount: 0,
          subscriptionWalletAmount: 49000,
          rentalFeeByStoreAmount: 30000,
        },
        storeCash: {
          collectedAmount: 120000,
          offsetAmount: 120000,
          unmatchedAmount: 0,
        },
        bankVerification: {
          sentAmount: 2000,
          refundedAmount: 2000,
          pendingRefundAmount: 0,
        },
        timeline: [],
        byProduct: [],
        byCategory: [],
      }),
    };
    const cacheService: any = {
      getOrSet: async (key: string, _ttl: number, fn: () => Promise<any>) => {
        cacheKeys.push(key);
        return fn();
      },
    };
    const service = new AnalyticsService(repo, cacheService);

    await assert.rejects(
      () => service.getStoreCashflow(10n, { role: 'STORE_OWNER', storeId: 10 }, { storeId: '99' } as any),
      ForbiddenException,
    );

    const res = await service.getStoreCashflow(10n, { role: 'STORE_OWNER', storeId: 10 }, {
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
      groupBy: 'month',
    } as any);

    assert.equal(cacheKeys[0].includes('cashflow:store:10:'), true);
    assert.equal(res.timezone, '+07:00');
    // Opening (100k) + Credit (99k) - Debit (49k) == Closing (150k), distinct from current availableBalance (250k)
    assert.equal(
      res.walletPeriod.openingBalance + res.walletPeriod.totalCredit - res.walletPeriod.totalDebit,
      res.walletPeriod.closingBalance,
    );
    assert.notEqual(res.walletPeriod.closingBalance, res.walletCurrent.availableBalance);
    // availableBalance is NOT reduced again by frozenBalance
    assert.equal(res.walletCurrent.availableBalance, 250000);
    assert.equal(res.walletCurrent.frozenBalance, 50000);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests();
