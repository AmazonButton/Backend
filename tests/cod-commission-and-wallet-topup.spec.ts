import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { OrdersRepository, COD_CREDIT_LIMIT_VND } from '../src/orders/orders.repository';
import { BillingChargesRepository } from '../src/billing-charges/billing-charges.repository';
import { BillingChargesService } from '../src/billing-charges/billing-charges.service';

async function runTests() {
  console.log('Running cod-commission-and-wallet-topup.spec.ts...');
  assert.equal(COD_CREDIT_LIMIT_VND, -100_000);

  // 1. assertCodCreditLimitInTx blocks COD at <= -100,000 VND, allows >-100,000 and allows PAYOS
  {
    const repo = new OrdersRepository({} as any);
    let mockBalance: number | null = -99_000;
    const mockTx: any = {
      storeWallet: {
        findUnique: async () => (mockBalance === null ? null : { balance: mockBalance }),
      },
    };

    await repo.assertCodCreditLimitInTx(mockTx, BigInt(1), 'COD');
    mockBalance = null;
    await repo.assertCodCreditLimitInTx(mockTx, BigInt(1), 'COD');

    mockBalance = -100_000;
    await assert.rejects(
      () => repo.assertCodCreditLimitInTx(mockTx, BigInt(1), 'COD'),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any)?.errorCode === 'STORE_COD_CREDIT_LIMIT_EXCEEDED',
    );

    mockBalance = -150_000;
    await repo.assertCodCreditLimitInTx(mockTx, BigInt(1), 'PAYOS');
    console.log('✓ COD credit limit (-100,000 VND) blocks new COD orders and allows PAYOS');
  }

  // 2. debitCodCommissionInTx deducts commission into negative balance idempotently
  {
    const repo = new OrdersRepository({} as any);
    let walletBalance = 0;
    const txLogs: any[] = [];

    const mockTx: any = {
      $executeRawUnsafe: async () => 1,
      $queryRawUnsafe: async () => [{ wallet_id: BigInt(9), store_id: BigInt(12), balance: walletBalance, frozen_balance: 0 }],
      walletTransaction: {
        findFirst: async ({ where }: any) =>
          txLogs.find(
            (t) =>
              t.walletId === where.walletId &&
              t.type === where.type &&
              t.referenceId === where.referenceId,
          ) || null,
        create: async ({ data }: any) => {
          txLogs.push(data);
          return data;
        },
      },
      storeWallet: {
        update: async ({ data }: any) => {
          walletBalance = Number(data.balance);
          return { walletId: BigInt(9), balance: data.balance };
        },
      },
    };

    const codOrder = {
      order_code: 'ORD-55',
      store_id: BigInt(12),
      payment_method: 'COD',
      total_amount: 100_000,
      commission_amount: 1_000,
    };

    await repo.debitCodCommissionInTx(mockTx, codOrder, BigInt(55));
    assert.equal(walletBalance, -1_000);
    assert.equal(txLogs.length, 1);
    assert.equal(txLogs[0].type, 'COD_COMMISSION_DEBIT');
    assert.equal(Number(txLogs[0].amount), -1_000);
    assert.equal(Number(txLogs[0].balanceBefore), 0);
    assert.equal(Number(txLogs[0].balanceAfter), -1_000);
    assert.equal(txLogs[0].referenceId, 'ORDER:55');

    // Second call (e.g. DELIVERED -> COMPLETED) is idempotent
    await repo.debitCodCommissionInTx(mockTx, codOrder, BigInt(55));
    assert.equal(walletBalance, -1_000);
    assert.equal(txLogs.length, 1);

    // PAYOS orders are ignored
    await repo.debitCodCommissionInTx(
      mockTx,
      { ...codOrder, payment_method: 'PAYOS' },
      BigInt(56),
    );
    assert.equal(txLogs.length, 1);
    console.log('✓ COD commission debit deducts into negative balance idempotently');
  }

  // 3. BillingChargesService.createStoreWalletTopupCharge validates bounds
  {
    let capturedInput: any = null;
    const mockBillingRepo: any = {
      createChargeWithLines: async (input: any) => {
        capturedInput = input;
        return { chargeId: BigInt(77), ...input };
      },
    };
    const svc = new BillingChargesService(mockBillingRepo);

    await assert.rejects(
      () => svc.createStoreWalletTopupCharge({ storeId: BigInt(12), amount: 5000 }),
      BadRequestException,
    );
    await assert.rejects(
      () => svc.createStoreWalletTopupCharge({ storeId: BigInt(12), amount: 50_000_001 }),
      BadRequestException,
    );

    const charge = await svc.createStoreWalletTopupCharge({ storeId: BigInt(12), amount: 200_000 });
    assert.equal(charge.purpose, 'STORE_WALLET_TOPUP');
    assert.equal(capturedInput.targetType, 'STORE');
    assert.equal(capturedInput.payerStoreId, BigInt(12));
    assert.equal(capturedInput.totalAmount, 200_000);
    console.log('✓ BillingChargesService.createStoreWalletTopupCharge validates & creates charge');
  }

  // 4. BillingChargesRepository.settleChargeAtomicTx credits WALLET_TOPUP & offsets negative balance
  {
    let walletBalance = -50_000;
    let chargeStatus = 'PENDING';
    const txLogs: any[] = [];

    const mockTx: any = {
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('billing_charges')) {
          return [
            {
              charge_id: BigInt(77),
              charge_code: 'CHG-77',
              purpose: 'STORE_WALLET_TOPUP',
              target_type: 'STORE',
              target_id: BigInt(12),
              total_amount: 200_000,
              status: chargeStatus,
            },
          ];
        }
        return [{ wallet_id: BigInt(9), store_id: BigInt(12), balance: walletBalance, frozen_balance: 0 }];
      },
      $executeRawUnsafe: async () => 1,
      billingCharge: {
        updateMany: async () => {
          chargeStatus = 'PAID';
          return { count: 1 };
        },
        findUnique: async () => ({ chargeId: BigInt(77), status: chargeStatus, lines: [] }),
      },
      walletTransaction: {
        findFirst: async () => txLogs.find((t) => t.referenceId === 'CHARGE:77') || null,
        create: async ({ data }: any) => {
          txLogs.push(data);
          return data;
        },
      },
      storeWallet: {
        update: async ({ data }: any) => {
          walletBalance = Number(data.balance);
          return { walletId: BigInt(9), balance: data.balance };
        },
      },
    };

    const mockPrisma: any = {
      $transaction: async (fn: any) => fn(mockTx),
    };
    const billingRepo = new BillingChargesRepository(mockPrisma);

    const res: any = await billingRepo.settleChargeAtomicTx(BigInt(77), {
      verified: true,
      provider: 'PAYOS',
      providerTransactionCode: 'PAYOS-REF-77',
      amount: 200_000,
      currency: 'VND',
    });

    assert.equal(res.alreadySettled, false);
    assert.equal(res.walletBalance, '150000');
    assert.equal(walletBalance, 150_000);
    assert.equal(txLogs.length, 1);
    assert.equal(txLogs[0].type, 'WALLET_TOPUP');
    assert.equal(Number(txLogs[0].balanceBefore), -50_000);
    assert.equal(Number(txLogs[0].balanceAfter), 150_000);
    console.log('✓ Store wallet PayOS topup credits WALLET_TOPUP and offsets negative COD debt');
  }

  console.log('All cod-commission-and-wallet-topup tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
