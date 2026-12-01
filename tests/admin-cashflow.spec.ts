import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { AdminController } from '../src/admin/admin.controller';
import { AdminService } from '../src/admin/admin.service';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';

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
  console.log('🧪 BATCH 2: ADMIN CASHFLOW & RECONCILIATION TDD TESTS');
  console.log('================================================================\n');

  await test('2.1 RBAC allows SUPER_ADMIN, SYSTEM_ADMIN, ADMIN read-only on cashflow & reconciliation', async () => {
    for (const method of ['getAdminCashflow', 'getAdminReconciliation']) {
      const roles = Reflect.getMetadata(ROLES_KEY, (AdminController.prototype as any)[method]);
      assert.deepEqual(roles, ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN']);
    }
  });

  await test('2.2 Separates realCashInflow, internalLedgerMovements, platformRevenue & storeCashCollected without double counting', async () => {
    const repo: any = {
      getAdminCashflowData: async () => ({
        realCashInflow: {
          orderPayosReceiptsTotal: 100000,
          orderPayosValidAmount: 100000,
          orderPayosExcessAmount: 0,
          billingPayosReceiptsTotal: 50000,
          storeBankVerifyInboundTotal: 2000,
          customerBankVerifyInboundTotal: 2000,
          totalRealCashInflow: 154000,
        },
        internalLedgerMovements: {
          orderRevenueCreditedToWallets: 99000,
          subscriptionPaidByWallet: 49000,
          storeCashWalletOffset: 30000,
        },
        platformRevenue: {
          commissionTotal: 1500,
          commissionFromPayos: 1000,
          commissionFromCod: 500,
          subscriptionFeeTotal: 49000,
          rentalFeeCustomer: 20000,
          rentalFeeStore: 30000,
          depositDeductions: 0,
          totalPlatformRevenue: 100500,
        },
        storeCashCollected: {
          codCollectedByStores: 50000,
          rentalCashCollectedByStores: 30000,
          totalStoreCashCollected: 80000,
        },
        realCashOutflow: {
          storeWithdrawalsSucceeded: 70000,
          orderRefundsSettled: 0,
          depositRefundsSucceeded: 0,
          storeBankVerifyRefunded: 2000,
          customerBankVerifyRefunded: 2000,
          totalRealCashOutflow: 74000,
        },
        billingOverpayment: {
          totalAmount: 10000,
          openAmount: 4000,
          resolvedObligationsAmount: 6000,
          actualPayoutAmount: 0,
        },
        pendingObligations: {
          storeWalletsAvailable: 200000,
          storeWalletsFrozen: 50000,
          rentalDepositsHeld: 100000,
          rentalDepositsRefundReserved: 20000,
          orderRefundsPending: 0,
          storeBankVerifyPendingRefund: 0,
          customerBankVerifyPendingRefund: 0,
          billingOverpaymentOpen: 4000,
          payoutsPendingReconciliation: 15000,
        },
        timeline: [],
      }),
    };
    const cacheService: any = {
      getOrSet: async (_k: string, _ttl: number, fn: () => Promise<any>) => fn(),
    };
    const service = new AdminService(repo, undefined, cacheService);

    const res = await service.getAdminCashflow({ groupBy: 'year' } as any);

    // 100k PayOS order + 50k billing + 2k + 2k = 154k (wallet subscription 49k & 1k commission NOT double-counted!)
    assert.equal(res.realCashInflow.totalRealCashInflow, 154000);
    assert.equal(res.internalLedgerMovements.subscriptionPaidByWallet, 49000);
    // BillingOverpayment RESOLVED (6k) kept separate from actual cash outflow (74k)
    assert.equal(res.billingOverpayment.resolvedObligationsAmount, 6000);
    assert.equal(res.billingOverpayment.actualPayoutAmount, 0);
    // Frozen balance (50k) tracked cleanly without adding pending withdrawals on top
    assert.equal(res.pendingObligations.storeWalletsFrozen, 50000);
  });

  await test('2.3 Rejects invalid reconciliation type', async () => {
    const service = new AdminService({} as any);
    await assert.rejects(
      () => service.getAdminReconciliation('invalid-type' as any, {} as any),
      BadRequestException,
    );
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests();
