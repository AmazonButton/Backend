import 'dotenv/config';
import assert from 'node:assert/strict';
import { PrismaService } from '../src/prisma/prisma.service';
import { AnalyticsRepository } from '../src/analytics/analytics.repository';
import { AdminRepository } from '../src/admin/admin.repository';
import { CustomersRepository } from '../src/customers/customers.repository';
import { buildCashflowDateRange } from '../src/common/cashflow/cashflow-date.util';

async function runPgVerify() {
  const prisma = new PrismaService();
  await prisma.$connect();

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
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
  console.log('🧪 REAL POSTGRESQL CASHFLOW & RECONCILIATION VERIFICATION');
  console.log('================================================================\n');

  const range = buildCashflowDateRange('2026-01-01', '2026-12-31', 'month');
  const analyticsRepo = new AnalyticsRepository(prisma);
  const adminRepo = new AdminRepository(prisma);
  const customersRepo = new CustomersRepository(prisma);

  await test('PG-1 AnalyticsRepository.getStoreCashflowData & sub-tables execute cleanly on real DB', async () => {
    const cf = await analyticsRepo.getStoreCashflowData(1n, range, 'month');
    assert.equal(typeof cf.sales.gmv, 'number');
    assert.equal(typeof cf.paymentChannels.payosPendingSettlementAmount, 'number');
    assert.equal(typeof cf.paymentChannels.codUncollectedAmount, 'number');
    assert.equal(
      cf.walletPeriod.openingBalance + cf.walletPeriod.totalCredit - cf.walletPeriod.totalDebit,
      cf.walletPeriod.closingBalance,
    );

    const ledger = await analyticsRepo.getStoreCashflowLedger(1n, range, { page: 1, pageSize: 5 });
    assert.ok(Array.isArray(ledger.items));

    const wdr = await analyticsRepo.getStoreCashflowWithdrawals(1n, range, { page: 1, pageSize: 5 });
    assert.ok(Array.isArray(wdr.items));

    const cash = await analyticsRepo.getStoreCashflowStoreCash(1n, range, { page: 1, pageSize: 5 });
    assert.ok(Array.isArray(cash.items));
  });

  await test('PG-2 AdminRepository.getAdminCashflowData executes cleanly & timeline totals match summary', async () => {
    const cf = await adminRepo.getAdminCashflowData(range, 'month');
    const sumTimelineIn = cf.timeline.reduce((acc, t) => acc + t.realCashInflow, 0);
    const sumTimelineOut = cf.timeline.reduce((acc, t) => acc + t.realCashOutflow, 0);
    assert.ok(Math.abs(sumTimelineIn - cf.realCashInflow.totalRealCashInflow) < 0.01, `inflow mismatch: ${sumTimelineIn} vs ${cf.realCashInflow.totalRealCashInflow}`);
    assert.ok(Math.abs(sumTimelineOut - cf.realCashOutflow.totalRealCashOutflow) < 0.01, `outflow mismatch: ${sumTimelineOut} vs ${cf.realCashOutflow.totalRealCashOutflow}`);
  });

  await test('PG-3 AdminRepository.getAdminReconciliation executes all 7 types cleanly on real DB', async () => {
    for (const type of ['orders', 'wallets', 'deposits', 'payouts', 'overpayments', 'bank-verifications', 'store-cash']) {
      const res = await adminRepo.getAdminReconciliation(type, { page: 1, pageSize: 5 });
      assert.ok(Array.isArray(res.items), `Expected array for ${type}`);
    }
  });

  await test('PG-4 CustomersRepository.getCustomerCashflowData & transactions execute cleanly on real DB', async () => {
    const anyCustomer = await prisma.customerProfile.findFirst({ select: { userId: true } });
    const uid = anyCustomer?.userId ?? 1n;
    const cf = await customersRepo.getCustomerCashflowData(uid, range, 'month');
    assert.equal(typeof cf.totalReceivedBack, 'number');
    assert.equal(
      cf.totalReceivedBack,
      cf.orderRefunds.settledAmount + cf.deposits.refundedInPeriodAmount + cf.bankVerification.refundedAmount,
    );

    const txs = await customersRepo.getCustomerCashflowTransactions(uid, range, { page: 1, pageSize: 5 });
    assert.ok(Array.isArray(txs.items));
  });

  await test('PG-5 (Rolled-back fixture) Admin excludes MERGED_INTO_CONFIRMED observations from summary & timeline', async () => {
    const ROLLBACK = Symbol('ROLLBACK');
    try {
      await prisma.$transaction(async (tx) => {
        const range2099 = buildCashflowDateRange('2099-06-01', '2099-06-30', 'month');
        const ts = new Date('2099-06-15T10:00:00.000Z');
        const confirmed = await tx.customerBankInboundTransaction.create({
          data: {
            provider: 'PAYOS',
            channel: 'TEST_PG5',
            providerTransactionRef: `PG5-CONF-${Date.now()}`,
            amount: 2000,
            receivedAt: ts,
            matchDecision: 'CONFIRMED',
            sessionMatchStatus: 'MATCHED_SESSION',
          },
        });
        await tx.customerBankInboundTransaction.create({
          data: {
            provider: 'PAYOS',
            channel: 'TEST_PG5',
            providerTransactionRef: `PG5-OBS-${Date.now()}`,
            amount: 2000,
            receivedAt: ts,
            matchDecision: 'MERGED_INTO_CONFIRMED',
            sessionMatchStatus: 'MATCHED_SESSION',
            mergedIntoInboundId: confirmed.id,
          },
        });

        const txAdminRepo = new AdminRepository(tx as any);
        const cf = await txAdminRepo.getAdminCashflowData(range2099, 'month');
        assert.equal(cf.realCashInflow.customerBankVerifyInboundTotal, 2000);
        const juneBucket = cf.timeline.find((t) => t.period === '2099-06');
        assert.equal(juneBucket?.realCashInflow, 2000);
        throw ROLLBACK;
      });
    } catch (err) {
      if (err !== ROLLBACK) throw err;
    }
  });

  await test('PG-6 (Rolled-back fixture) Store bankVerification filters refundedAmount by refunded_at (Month 2 = 2000)', async () => {
    const ROLLBACK = Symbol('ROLLBACK');
    const anyStore = await prisma.store.findFirst({ select: { storeId: true } });
    assert.ok(anyStore, 'Need at least 1 store in DB for rolled-back fixture');
    try {
      await prisma.$transaction(async (tx) => {
        const bankAcc =
          (await tx.storeBankAccount.findFirst({ where: { storeId: anyStore.storeId } })) ||
          (await tx.storeBankAccount.create({
            data: {
              storeId: anyStore.storeId,
              bankBin: '970436',
              bankCode: 'VCB',
              bankName: 'Vietcombank',
              accountNumberEncrypted: 'enc',
              accountNumberHash: `hash-pg6-${Date.now()}`,
              accountName: 'PG6 TEST',
            },
          }));
        const vtx = await tx.bankAccountVerificationTransaction.create({
          data: {
            bankAccountId: bankAcc.id,
            referenceCode: `PG6-REF-${Date.now()}`,
            expectedAmount: 2000,
            receivedAmount: 2000,
            status: 'REFUNDED',
            expiresAt: new Date('2099-01-16T00:00:00.000Z'),
          },
        });
        const receipt = await tx.storeBankInboundReceipt.create({
          data: {
            verificationTxId: vtx.id,
            providerTransactionId: `PG6-IN-${Date.now()}`,
            amount: 2000,
            receivedAt: new Date('2099-01-15T10:00:00.000Z'),
            matchStatus: 'MATCHED',
          },
        });
        await tx.storeBankRefundObligation.create({
          data: {
            receiptId: receipt.id,
            refundAmount: 2000,
            refundReference: `PG6-RREF-${Date.now()}`,
            refundStatus: 'REFUNDED',
            refundedAt: new Date('2099-02-05T10:00:00.000Z'),
          },
        });

        const rangeFeb = buildCashflowDateRange('2099-02-01', '2099-02-28', 'month');
        const txAnalyticsRepo = new AnalyticsRepository(tx as any);
        const cf = await txAnalyticsRepo.getStoreCashflowData(anyStore.storeId, rangeFeb, 'month');
        assert.equal(cf.bankVerification.sentAmount, 0);
        assert.equal(cf.bankVerification.refundedAmount, 2000);
        throw ROLLBACK;
      });
    } catch (err) {
      if (err !== ROLLBACK) throw err;
    }
  });

  await prisma.$disconnect();
  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runPgVerify();
