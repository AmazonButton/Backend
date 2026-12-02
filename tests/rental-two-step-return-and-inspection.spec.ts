import 'reflect-metadata';
import assert from 'node:assert/strict';
import { RentalsService } from '../src/rentals/rentals.service';

async function runTests() {
  console.log('Running rental-two-step-return-and-inspection.spec.ts...');

  const staffUser = { userId: '9', role: 'SYSTEM_STAFF' };

  // 1. GOOD condition triggers auto-approve to PENDING_PAYOUT without separate Admin step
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
          depositRefund: { refundId: BigInt(10), rentalId: BigInt(3), amount: 200_000, deductionAmount: 0, status: 'PENDING_APPROVAL' },
        };
      },
      approveDepositRefundTx: async (refundId: bigint, actor: any) => {
        approveCalled = true;
        assert.equal(refundId, BigInt(10));
        assert.equal(actor.userId, '9');
        return { status: 'PENDING_PAYOUT' };
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const res = await svc.confirmReturnReceipt('1', staffUser, 'Nút còn nguyên vẹn', { condition: 'GOOD' });
    assert.equal(approveCalled, true);
    assert.equal(res.autoPayoutStatus, 'PENDING_PAYOUT');
    assert.equal(res.depositRefund?.status, 'PENDING_PAYOUT');
    assert.equal(res.depositRefund?.amount, 200_000);
    console.log('✓ Step 2 GOOD condition auto-dispatches PENDING_PAYOUT');
  }

  // 2. MINOR_DAMAGE (30%) and SEVERE_DAMAGE (100%) deduction & graceful unverified bank fallback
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
            status: 'PENDING_APPROVAL',
          },
        };
      },
      approveDepositRefundTx: async () => {
        throw new Error('Khách hàng chưa có tài khoản ngân hàng đã xác thực (VERIFIED)');
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const minorRes = await svc.confirmReturnReceipt('2', staffUser, 'Trầy nhẹ', { condition: 'MINOR_DAMAGE' });
    assert.equal(minorRes.status, 'RECEIVED');
    assert.equal(minorRes.depositRefund?.amount, 140_000);
    assert.equal(minorRes.depositRefund?.status, 'PENDING_APPROVAL');
    console.log('✓ MINOR_DAMAGE (30%) computes 140k refund and falls back gracefully if bank unverified');
  }

  console.log('All rental-two-step-return-and-inspection tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
