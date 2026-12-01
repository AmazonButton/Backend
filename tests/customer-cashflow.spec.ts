import 'reflect-metadata';
import assert from 'node:assert/strict';
import { CustomersController } from '../src/customers/customers.controller';
import { CustomersService } from '../src/customers/customers.service';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';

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
  console.log('🧪 BATCH 3: CUSTOMER CASHFLOW & TRANSACTIONS TDD TESTS');
  console.log('================================================================\n');

  await test('3.1 Enforces JwtAuthGuard + RolesGuard with @Roles(CUSTOMER) on cashflow endpoints', async () => {
    const classGuards = Reflect.getMetadata('__guards__', CustomersController) || [];
    for (const method of ['getCustomerCashflow', 'getCustomerCashflowTransactions']) {
      const roles = Reflect.getMetadata(ROLES_KEY, (CustomersController.prototype as any)[method]);
      const methodGuards = Reflect.getMetadata('__guards__', (CustomersController.prototype as any)[method]) || [];
      const allGuards = [...classGuards, ...methodGuards];
      assert.deepEqual(roles, ['CUSTOMER']);
      assert.equal(allGuards.includes(JwtAuthGuard), true);
      assert.equal(allGuards.includes(RolesGuard), true);
    }
  });

  await test('3.2 Separates purchases from held deposits, excludes store-paid rental fees, and isolates cache per customer', async () => {
    const cacheKeys: string[] = [];
    const repo: any = {
      getCustomerCashflowData: async (userId: bigint) => ({
        purchases: {
          subtotalAmount: 200000,
          shippingFee: 15000,
          discountAmount: 10000,
          paidTotal: 205000,
        },
        paymentMethods: {
          codAmount: 55000,
          payosAmount: 150000,
        },
        unpaid: {
          unpaidOrdersCount: 1,
          unpaidOrdersAmount: 45000,
        },
        rentalFeesByCustomer: 0, // store-paid rental fees excluded
        deposits: {
          collectedAmount: 300000,
          heldAmount: 200000,
          refundReservedAmount: 50000,
          refundedAmount: 30000,
          deductedAmount: 20000,
          deductionDetails: [
            { rentalCode: 'RNT-1', deductedAmount: 20000, reason: 'Hư vỏ nút' },
          ],
        },
        orderRefunds: {
          totalAmount: 40000,
          pendingVerificationAmount: 0,
          processingAmount: 10000,
          settledAmount: 30000,
          failedAmount: 0,
        },
        bankVerification: {
          attemptsCount: 1,
          sentAmount: 2000,
          refundedAmount: 2000,
          pendingRefundAmount: 0,
        },
        totalReceivedBack: 62000, // 30k order + 30k deposit + 2k verify (pending NOT included)
        timeline: [],
        byStore: [],
      }),
    };
    const cacheService: any = {
      getOrSet: async (key: string, _ttl: number, fn: () => Promise<any>) => {
        cacheKeys.push(key);
        return fn();
      },
    };
    const service = new CustomersService(repo, cacheService);

    const res = await service.getCustomerCashflow(42n, { groupBy: 'month' } as any);
    assert.equal(cacheKeys[0].startsWith('cashflow:customer:42:'), true);
    assert.equal(res.rentalFeesByCustomer, 0);
    assert.equal(res.totalReceivedBack, 62000);
    assert.equal(res.purchases.discountAmount, 10000);
    assert.equal(res.deposits.deductionDetails.length, 1);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests();
