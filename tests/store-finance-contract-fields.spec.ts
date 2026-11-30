import 'reflect-metadata';
import assert from 'node:assert/strict';
import { WalletMapper } from '../src/store-wallet/mappers/wallet.mapper';
import { BankVerificationService } from '../src/bank-verification/bank-verification.service';
import { AnalyticsService } from '../src/analytics/analytics.service';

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
  console.log('🧪 STORE FINANCE CONTRACT FIELDS (WALLET, BANK VERIFY, ANALYTICS)');
  console.log('================================================================\n');

  await test('1.1 WalletMapper.toWalletDto returns availableBalance, frozenBalance, asOf, and ledgerNote', () => {
    const dto = WalletMapper.toWalletDto({
      walletId: BigInt(10),
      storeId: BigInt(5),
      balance: 1500000,
      frozenBalance: 250000,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    assert.equal(dto.balance, 1500000);
    assert.equal(dto.availableBalance, 1500000);
    assert.equal(dto.frozenBalance, 250000);
    assert.ok(!Number.isNaN(Date.parse(dto.asOf)));
    assert.ok(dto.ledgerNote.length > 0);
  });

  await test('2.1 BankVerificationService separates requested/received/obligation/refunded/pending amounts', () => {
    const svc = new BankVerificationService({} as any, {} as any, {} as any);
    const pendingTx = svc.formatVerificationTransaction({
      id: BigInt(1),
      bankAccountId: BigInt(2),
      referenceCode: 'VERIFY-01',
      expectedAmount: 2000,
      receivedAmount: null,
      status: 'PENDING',
      refundStatus: 'PENDING_REFUND',
      providerTransactionId: 'payos_tx_99',
      verifiedAt: null,
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      bankAccount: { storeId: BigInt(5), bankBin: '970422', bankName: 'MB', accountName: 'OWNER' },
    });
    assert.equal(pendingTx.requestedAmount, 2000);
    assert.equal(pendingTx.receivedAmount, null);
    assert.equal(pendingTx.refundObligationAmount, null);
    assert.equal(pendingTx.refundedAmount, 0);
    assert.equal(pendingTx.pendingRefundAmount, null);
    assert.equal(pendingTx.providerTransactionId, 'payos_tx_99');
    assert.equal(pendingTx.reconciliationStatus, 'PENDING_REFUND');
    assert.equal(pendingTx.confirmedAt, null);

    const verifiedPendingRefund = svc.formatVerificationTransaction({
      id: BigInt(2),
      bankAccountId: BigInt(2),
      referenceCode: 'VERIFY-02',
      expectedAmount: 2000,
      receivedAmount: 2000,
      status: 'VERIFIED',
      refundStatus: 'PROCESSING',
      providerTransactionId: 'payos_tx_100',
      verifiedAt: new Date('2026-11-30T10:00:00Z'),
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      bankAccount: { storeId: BigInt(5), bankBin: '970422', bankName: 'MB', accountName: 'OWNER' },
    });
    assert.equal(verifiedPendingRefund.receivedAmount, 2000);
    assert.equal(verifiedPendingRefund.refundObligationAmount, 2000);
    assert.equal(verifiedPendingRefund.refundedAmount, 0);
    assert.equal(verifiedPendingRefund.pendingRefundAmount, 2000);
    assert.ok(verifiedPendingRefund.confirmedAt);
  });

  await test('3.1 AnalyticsService returns timezone +07:00 and periodBoundary on dashboard and finance', async () => {
    const mockRepo: any = {
      getDashboardData: async () => ({
        summary: { totalOrders: 10, gmv: 500000, realizedRevenue: 400000, platformCommission: 4000, netRevenue: 396000, paidRevenue: 400000 },
        devices: { activeDevices: 2 },
        chartData: [],
      }),
      getFinanceAnalytics: async () => ({ summary: {}, withdrawals: { items: [], total: 0, page: 1, pageSize: 20 } }),
    };
    const svc = new AnalyticsService(mockRepo);
    const dash: any = await svc.getDashboardAnalytics('5', { role: 'STORE_OWNER', storeId: '5' }, { fromDate: '2026-11-01', toDate: '2026-11-30' });
    assert.equal(dash.timezone, '+07:00');
    assert.equal(dash.periodBoundary.from, '2026-10-31T17:00:00.000Z');
    assert.equal(dash.periodBoundary.toExclusive, '2026-11-30T17:00:00.000Z');

    const fin: any = await svc.getFinanceAnalytics({ role: 'STORE_OWNER', storeId: '5' }, { fromDate: '2026-11-01', toDate: '2026-11-30' });
    assert.equal(fin.timezone, '+07:00');
    assert.equal(fin.periodBoundary.from, '2026-10-31T17:00:00.000Z');
  });

  console.log(`\n📊 RESULTS: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
