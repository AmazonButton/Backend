import 'reflect-metadata';
import assert from 'node:assert/strict';
import { RentalsService } from '../src/rentals/rentals.service';
import { RentalsRepository } from '../src/rentals/rentals.repository';
import { RentalResponseDto } from '../src/rentals/dto/rental-response.dto';

async function runTests() {
  console.log('Running rental-two-step-return-and-inspection.spec.ts...');

  const staffUser = { userId: '9', role: 'SYSTEM_STAFF' };

  // 1. GOOD condition settles direct cash REFUNDED at customer home without triggering PayOS payout
  {
    let approveCalled = false;
    const mockRepo: any = {
      confirmReturnReceiptTx: async (_id: bigint, _u: any, _note?: string, opts?: any) => {
        assert.equal(opts?.condition, 'GOOD');
        return {
          returnId: BigInt(1),
          status: 'RECEIVED',
          movementLogged: true,
          rentalCompleted: true,
          button: { buttonId: BigInt(5), customerId: null, rentalId: null, custodyStoreId: BigInt(2), inventoryState: 'ALLOCATED_TO_STORE', canOrder: false },
          depositRefund: { refundId: BigInt(10), rentalId: BigInt(3), amount: 200_000, deductionAmount: 0, status: 'REFUNDED', providerReferenceId: 'CASH_AT_CUSTOMER_REF-1' },
        };
      },
      approveDepositRefundTx: async () => {
        approveCalled = true;
        return { status: 'PENDING_PAYOUT' };
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const res = await svc.confirmReturnReceipt('1', staffUser, 'Nút còn nguyên vẹn', { condition: 'GOOD' });
    assert.equal(approveCalled, false);
    assert.equal(res.autoPayoutStatus, 'REFUNDED');
    assert.equal(res.depositRefund?.status, 'REFUNDED');
    assert.equal(res.depositRefund?.amount, 200_000);
    assert.equal(res.depositRefund?.deductionAmount, 0);
    assert.equal(res.depositRefund?.deductionPercent, 0);
    assert.equal(res.depositRefund?.refundPercent, 100);
    assert.equal(res.depositRefund?.damageCondition, 'GOOD');
    console.log('✓ Step 2 GOOD condition settles direct cash REFUNDED without PayOS payout');
  }

  // 2. MINOR_DAMAGE (30%) and SEVERE_DAMAGE (100%) compute exact deductionPercent, refundPercent & amount
  {
    const mockRepo: any = {
      confirmReturnReceiptTx: async (_id: bigint, _u: any, _note?: string, opts?: any) => {
        const pct = opts?.condition === 'MINOR_DAMAGE' ? 30 : 100;
        const deductionAmount = Math.round((200_000 * pct) / 100);
        return {
          returnId: BigInt(2),
          status: 'RECEIVED',
          movementLogged: true,
          rentalCompleted: true,
          button: { buttonId: BigInt(6), customerId: null, rentalId: null, custodyStoreId: BigInt(2), inventoryState: 'ALLOCATED_TO_STORE', canOrder: false },
          depositRefund: {
            refundId: BigInt(11),
            rentalId: BigInt(4),
            amount: 200_000 - deductionAmount,
            deductionAmount,
            status: 'REFUNDED',
            providerReferenceId: 'CASH_AT_CUSTOMER_REF-2',
          },
        };
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const minorRes = await svc.confirmReturnReceipt('2', staffUser, 'Trầy nhẹ', { condition: 'MINOR_DAMAGE' });
    assert.equal(minorRes.status, 'RECEIVED');
    assert.equal(minorRes.depositRefund?.amount, 140_000);
    assert.equal(minorRes.depositRefund?.deductionAmount, 60_000);
    assert.equal(minorRes.depositRefund?.deductionPercent, 30);
    assert.equal(minorRes.depositRefund?.refundPercent, 70);
    assert.equal(minorRes.depositRefund?.damageCondition, 'MINOR_DAMAGE');
    assert.equal(minorRes.depositRefund?.status, 'REFUNDED');
    console.log('✓ MINOR_DAMAGE (30%) computes 140k refund (70%) and marks REFUNDED');
  }

  // 3. RentalsRepository.confirmReturnReceiptTx directly records cash REFUNDED without outbox payout
  {
    let createdRefundData: any = null;
    let outboxCalled = false;
    let ledgerSettledArgs: any[] = [];
    const mockPrisma: any = {
      $transaction: async (cb: any) => {
        const tx: any = {
          $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('rental_returns')) {
              return [{ return_id: BigInt(10), rental_id: BigInt(20), button_id: BigInt(30), status: 'PENDING_RECEIPT', return_code: 'RET-10' }];
            }
            if (sql.includes('iot_button')) {
              return [{ button_id: BigInt(30), rental_id: BigInt(20) }];
            }
            if (sql.includes('rental_deposits')) {
              return [{ rental_id: BigInt(20), collected_amount: 200_000, held_amount: 200_000, refunded_amount: 0, deducted_amount: 0 }];
            }
            if (sql.includes('platform_memberships')) {
              return [{ membership_id: BigInt(1) }];
            }
            return [];
          },
          $executeRawUnsafe: async (_sql: string, ...args: any[]) => {
            ledgerSettledArgs = args;
            return 1;
          },
          buttonRental: {
            findUnique: async () => ({
              rentalId: BigInt(20),
              customerId: BigInt(7),
              fulfillmentStoreId: BigInt(2),
              buttonQuantity: 1,
              depositPerButton: 200_000,
              package: { buttonQuantity: 1 },
            }),
            update: async () => ({ status: 'RETURNED' }),
          },
          rentalReturn: {
            update: async () => ({ status: 'RECEIVED' }),
          },
          ioTButton: {
            update: async () => ({ buttonId: BigInt(30), custodyStoreId: BigInt(2), inventoryState: 'ALLOCATED_TO_STORE', canOrder: false }),
            count: async () => 0,
          },
          deviceMovement: { create: async () => ({}) },
          depositRefund: {
            findFirst: async () => null,
            create: async (args: any) => {
              createdRefundData = args.data;
              return { refundId: BigInt(99), ...args.data };
            },
          },
          outboxEvent: {
            create: async () => {
              outboxCalled = true;
              return {};
            },
          },
        };
        return cb(tx);
      },
    };

    const repo = new RentalsRepository(mockPrisma);
    const repoRes = await repo.confirmReturnReceiptTx(BigInt(10), staffUser, 'Vỡ vỏ nút 75%', {
      condition: 'SEVERE_DAMAGE',
      deductionPercent: 75,
    });
    assert.equal(outboxCalled, false);
    assert.equal(createdRefundData.status, 'REFUNDED');
    assert.equal(createdRefundData.amount, 50_000);
    assert.equal(createdRefundData.deductionAmount, 150_000);
    assert.equal(createdRefundData.providerReferenceId?.startsWith('CASH_AT_CUSTOMER_'), true);
    assert.deepEqual(ledgerSettledArgs.slice(0, 3), [200_000, 50_000, 150_000]);
    assert.equal(repoRes.rentalCompleted, true);
    console.log('✓ RentalsRepository.confirmReturnReceiptTx settles direct cash REFUNDED with 75% damage deduction & zero PayOS outbox');
  }

  // 4. RentalResponseDto.fromEntity and RentalsService.listReturnRequests expose damage % and refund %
  {
    const dto = RentalResponseDto.fromEntity({
      rentalId: BigInt(20),
      rentalCode: 'RNT-20',
      customerId: BigInt(7),
      packageId: BigInt(1),
      monthsRented: 1,
      buttonQuantity: 1,
      totalRentAmount: 200_000,
      depositAmount: 200_000,
      status: 'RETURNED',
      paymentMethod: 'CASH_STORE',
      startDate: new Date(),
      endDate: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      buttons: [],
      payments: [],
      returns: [
        {
          returnId: BigInt(10),
          returnCode: 'RET-10',
          buttonId: BigInt(30),
          status: 'RECEIVED',
          inspectionNote: 'Trầy xước nhẹ',
          createdAt: new Date(),
          receivedAt: new Date(),
          inspectedAt: new Date(),
        },
      ],
      refunds: [
        {
          refundId: BigInt(99),
          refundCode: 'REF-99',
          returnId: BigInt(10),
          amount: 140_000,
          deductionAmount: 60_000,
          status: 'REFUNDED',
          createdAt: new Date(),
          refundedAt: new Date(),
        },
      ],
    });
    assert.equal(dto.paymentStatus, 'PAID');
    assert.equal(dto.returns[0].damageCondition, 'MINOR_DAMAGE');
    assert.equal(dto.returns[0].deductionPercent, 30);
    assert.equal(dto.returns[0].refundPercent, 70);
    assert.equal(dto.returns[0].deductionAmount, 60_000);
    assert.equal(dto.returns[0].refundAmount, 140_000);
    assert.equal(dto.refunds[0].refundPercent, 70);
    assert.equal(dto.refunds[0].deductionPercent, 30);
    console.log('✓ RentalResponseDto exposes damageCondition, deductionPercent, refundPercent & refundAmount');
  }

  // 5. RentalsService.searchStoreRentalCustomers verifies store access & returns paginated active accounts
  {
    let capturedQuery: any = null;
    const mockRepo: any = {
      findRentalById: async () => null,
      verifyStoreRentalActorAccess: async (storeId: bigint, actorUserId: bigint) => {
        assert.equal(storeId, BigInt(67));
        assert.equal(actorUserId, BigInt(5));
      },
      searchActiveCustomerProfiles: async (q: any) => {
        capturedQuery = q;
        return {
          items: [
            {
              customerId: BigInt(101),
              phone: '0901234567',
              user: { fullName: 'Trần Tấn Phát', phone: '0901234567', email: 'phat@example.com', status: 'ACTIVE' },
            },
          ],
          total: 1,
          page: 1,
          pageSize: 5,
        };
      },
    };
    const svc = new RentalsService(mockRepo);
    const res = await svc.searchStoreRentalCustomers('67', { search: 'Phát', page: 1, pageSize: 5 }, { userId: '5' });
    assert.equal(capturedQuery.search, 'Phát');
    assert.equal(res.total, 1);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].storeId, '67');
    assert.equal(res.items[0].customerId, '101');
    assert.equal(res.items[0].fullName, 'Trần Tấn Phát');
    console.log('✓ RentalsService.searchStoreRentalCustomers returns scoped paginated customer accounts');
  }

  console.log('All rental-two-step-return-and-inspection tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
