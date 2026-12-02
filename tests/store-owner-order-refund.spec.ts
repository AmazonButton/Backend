import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { PaymentRefundsService } from '../src/payments/payment-refunds.service';

async function runTests() {
  console.log('Running store-owner-order-refund.spec.ts...');

  const now = new Date('2026-12-02T01:00:00.000Z');
  const shopAObligation = {
    obligationId: BigInt(10),
    orderId: BigInt(500),
    sourcePaymentTransactionId: BigInt(90),
    receiptId: BigInt(70),
    obligationType: 'ORDER_REFUND',
    refundAmount: 100_000,
    currency: 'VND',
    status: 'READY_FOR_PAYOUT',
    recipientVerificationStatus: 'VERIFIED_MATCHED_SOURCE',
    verificationNote: 'Matched verified source account',
    customerBankAccountId: BigInt(8),
    targetBankBin: '970422',
    targetAccountMasked: '******1234',
    targetAccountName: 'NGUYEN VAN A',
    snapshotLockedAt: now,
    activePayoutAttemptId: null,
    settledAttemptId: null,
    refundedAt: null,
    failureReason: null,
    createdAt: now,
    updatedAt: now,
    receipt: {
      receiptId: BigInt(70),
      provider: 'PAYOS',
      channel: 'QR',
      providerTransactionRef: 'PAYOS-REF-70',
      amount: 100_000,
      classification: 'ORDER_PAYMENT',
      sourceBankBin: '970422',
      sourceAccountMasked: '******1234',
      sourceEvidenceStatus: 'MATCHED',
      receivedAt: now,
    },
    order: {
      orderId: BigInt(500),
      orderCode: 'WEB-500',
      orderStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      customerId: BigInt(22),
      storeId: BigInt(12),
      createdAt: now,
      orderDate: now,
      totalAmount: 100_000,
      shippingRecipientName: 'Nguyen Van A',
      shippingPhone: '0901234567',
      shippingAddress: '123 Le Loi, Q1',
      customer: { phone: '0901234567', user: { fullName: 'Nguyen Van A' } },
      items: [
        {
          orderItemId: BigInt(1),
          productId: BigInt(99),
          productNameSnapshot: 'Nuoc suoi 20L',
          unitPriceSnapshot: 50_000,
          discountPercentSnapshot: 0,
          discountAmountSnapshot: 0,
          finalUnitPrice: 50_000,
          quantity: 2,
          itemSubtotal: 100_000,
        },
      ],
      store: { storeId: BigInt(12), ownerUserId: BigInt(5), name: 'Shop A', code: 'SA' },
    },
    payoutAttempts: [],
  };

  // 1. STORE_OWNER A gets detail with PLATFORM_ESCROW & canPayout: true; STORE_MANAGER rejected
  {
    const mockRepo: any = {
      findObligationWithStoreForOwnerCheck: async () => shopAObligation,
      getObligationFundingSummary: async () => ({
        fundingSource: 'PLATFORM_ESCROW',
        walletId: '9',
        availableBalance: 0,
        frozenBalance: 0,
        heldAmount: 0,
        requiredWalletFundingAmount: 0,
        shortfallAmount: 0,
      }),
    };
    const svc = new PaymentRefundsService(mockRepo);

    const detail = await svc.getStoreOwnerObligationById('10', {
      userId: '5',
      role: 'STORE_OWNER',
      storeId: '12',
    });
    assert.equal(detail?.storeId, '12');
    assert.equal(detail?.fundingSource, 'PLATFORM_ESCROW');
    assert.equal(detail?.canPayout, true);
    assert.equal(detail?.requiredWalletFundingAmount, 0);

    await assert.rejects(
      () => svc.getStoreOwnerObligationById('10', { userId: '6', role: 'STORE_MANAGER', storeId: '12' }),
      ForbiddenException,
    );
    await assert.rejects(
      () => svc.getStoreOwnerObligationById('10', { userId: '99', role: 'STORE_OWNER', storeId: '13' }),
      (err: any) => err instanceof ForbiddenException && (err.getResponse() as any)?.errorCode === 'REFUND_STORE_ACCESS_DENIED',
    );
    console.log('✓ STORE_OWNER isolation & STORE_MANAGER rejection verified');
  }

  // 2. STORE_OWNER cannot access EXCESS_DUPLICATE or guest orders; STORE_WALLET shortfall blocks canPayout
  {
    const guestObl = {
      ...shopAObligation,
      obligationId: BigInt(11),
      order: { ...shopAObligation.order, customerId: null },
    };
    const excessObl = {
      ...shopAObligation,
      obligationId: BigInt(12),
      obligationType: 'EXCESS_DUPLICATE',
    };
    const mockRepo: any = {
      findObligationWithStoreForOwnerCheck: async (id: bigint) =>
        id === BigInt(11) ? guestObl : id === BigInt(12) ? excessObl : shopAObligation,
      getObligationFundingSummary: async () => ({
        fundingSource: 'STORE_WALLET',
        walletId: '9',
        availableBalance: 20_000,
        frozenBalance: 0,
        heldAmount: 0,
        requiredWalletFundingAmount: 100_000,
        shortfallAmount: 80_000,
      }),
    };
    const svc = new PaymentRefundsService(mockRepo);

    await assert.rejects(
      () => svc.getStoreOwnerObligationById('11', { userId: '5', role: 'STORE_OWNER', storeId: '12' }),
      (err: any) => err instanceof ForbiddenException && (err.getResponse() as any)?.errorCode === 'REFUND_NOT_ELIGIBLE',
    );
    await assert.rejects(
      () => svc.getStoreOwnerObligationById('12', { userId: '5', role: 'STORE_OWNER', storeId: '12' }),
      (err: any) => err instanceof ForbiddenException && (err.getResponse() as any)?.errorCode === 'REFUND_NOT_ELIGIBLE',
    );

    const detailShort = await svc.getStoreOwnerObligationById('10', {
      userId: '5',
      role: 'STORE_OWNER',
      storeId: '12',
    });
    assert.equal(detailShort?.canPayout, false);
    assert.equal(detailShort?.blockedReasonCode, 'STORE_WALLET_INSUFFICIENT_BALANCE');
    assert.equal(detailShort?.shortfallAmount, 80_000);
    assert.equal(detailShort?.order?.shippingRecipientName, 'Nguyen Van A');
    assert.equal(detailShort?.order?.customer?.fullName, 'Nguyen Van A');
    assert.equal(detailShort?.order?.store?.name, 'Shop A');
    assert.equal(detailShort?.order?.items?.length, 1);
    assert.equal(detailShort?.order?.items?.[0]?.productName, 'Nuoc suoi 20L');
    console.log('✓ Guest/EXCESS_DUPLICATE scoping & STORE_WALLET shortfall evaluation verified');
  }

  // 3. SUPER_ADMIN payout blocked for delegated ORDER_REFUND, allowed for EXCESS_DUPLICATE
  {
    let claimedId: bigint | null = null;
    const mockRepo: any = {
      findObligationById: async (id: bigint) =>
        id === BigInt(10)
          ? shopAObligation
          : { ...shopAObligation, obligationId: id, obligationType: 'EXCESS_DUPLICATE' },
      claimObligationForPayoutTx: async (id: bigint) => {
        claimedId = id;
        return { alreadySettled: true, obligation: { ...shopAObligation, obligationId: id, status: 'REFUNDED' } };
      },
    };
    const svc = new PaymentRefundsService(mockRepo);

    await assert.rejects(
      () => svc.initiateObligationPayout('10', {}, { userId: '1', role: 'SUPER_ADMIN' }),
      (err: any) => err instanceof ForbiddenException && (err.getResponse() as any)?.errorCode === 'REFUND_DELEGATED_TO_STORE_OWNER',
    );

    await svc.initiateObligationPayout('12', {}, { userId: '1', role: 'SUPER_ADMIN' });
    assert.equal(claimedId, BigInt(12));
    console.log('✓ Admin payout blocked for delegated ORDER_REFUND and preserved for EXCESS_DUPLICATE');
  }

  // 4. STORE_OWNER payout ignores client customerBankAccountId and delegates to claimObligationForPayoutTx
  {
    let capturedClaimOptions: any = null;
    const mockRepo: any = {
      findObligationWithStoreForOwnerCheck: async () => shopAObligation,
      getObligationFundingSummary: async () => ({
        fundingSource: 'PLATFORM_ESCROW',
        walletId: '9',
        availableBalance: 0,
        frozenBalance: 0,
        heldAmount: 0,
        requiredWalletFundingAmount: 0,
        shortfallAmount: 0,
      }),
      claimObligationForPayoutTx: async (_id: bigint, _actor: bigint, opts: any) => {
        capturedClaimOptions = opts;
        return { alreadySettled: true, obligation: { ...shopAObligation, status: 'REFUNDED' } };
      },
    };
    const svc = new PaymentRefundsService(mockRepo);
    await svc.initiateStoreOwnerObligationPayout(
      '10',
      { note: 'Shop cancelled item', customerBankAccountId: '999999' } as any,
      { userId: '5', role: 'STORE_OWNER', storeId: '12' },
    );
    assert.equal(capturedClaimOptions.note, 'Shop cancelled item');
    assert.equal(capturedClaimOptions.customerBankAccountId, null);
    console.log('✓ STORE_OWNER payout locks verified source bank & ignores client beneficiary overrides');
  }

  console.log('All store-owner-order-refund tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
