import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BillingChargesService } from '../src/billing-charges/billing-charges.service';
import { RentalsService } from '../src/rentals/rentals.service';
import { RentalsRepository } from '../src/rentals/rentals.repository';
import { OutboxConsumerService } from '../src/rentals/outbox-consumer.service';
import { CryptoVaultUtil } from '../src/common/utils/crypto-vault.util';
import { RentalExpiryCronService } from '../src/rentals/rental-expiry-cron.service';

async function runTests() {
  console.log('Running rental-bundle-refund-and-alerts.spec.ts...');

  // 1. Default createInitialRentalCharge bundles RENT + DEPOSIT together
  {
    let capturedInput: any = null;
    const mockRepo: any = {
      createChargeWithLines: async (input: any) => {
        capturedInput = input;
        return { chargeId: BigInt(100), ...input };
      },
    };
    const billingSvc = new BillingChargesService(mockRepo);
    await billingSvc.createInitialRentalCharge({
      rentalId: BigInt(1),
      customerId: BigInt(2),
      rentAmount: 79000,
      depositAmount: 200000,
      months: 1,
      buttonQuantity: 2,
    });

    assert.ok(capturedInput, 'Charge input should be captured');
    const lineTypes = capturedInput.lines.map((l: any) => l.lineType);
    assert.deepEqual(lineTypes, ['RENT', 'DEPOSIT']);
    const expectedSum = capturedInput.lines.reduce((s: number, l: any) => s + Number(l.amount), 0);
    assert.equal(capturedInput.totalAmount, expectedSum);
    assert.ok(capturedInput.totalAmount > 0);
    console.log('✓ createInitialRentalCharge bundles RENT + DEPOSIT in single upfront charge');
  }

  // 2. cancelRentalBeforeHandover leaves refund PENDING_APPROVAL for store owner & notifies Customer + Store Owner
  {
    const wsEvents: Array<{ customerId?: string; storeId?: string; event: string; payload: any }> = [];
    const notifCalls: any[] = [];
    let approveCalled = false;

    const mockRepo: any = {
      findRentalById: async () => null,
      cancelRentalBeforeHandoverTx: async () => ({
        alreadyCancelled: false,
        rental: {
          rentalId: BigInt(11),
          rentalCode: 'RNT-CANCEL-01',
          customerId: BigInt(22),
          fulfillmentStoreId: BigInt(3),
          fulfillmentStore: { storeId: BigInt(3), name: 'Shop Q9', ownerUserId: BigInt(330) },
          status: 'CANCELLED',
          customer: { userId: BigInt(220) },
        },
        depositRefund: {
          refundId: BigInt(77),
          rentalId: BigInt(11),
          amount: 279_000, // 200,000 deposit + 79,000 first-month rent
          status: 'PENDING_APPROVAL',
        },
      }),
      approveDepositRefundTx: async () => {
        approveCalled = true;
        return { status: 'PENDING_PAYOUT' };
      },
    };

    const mockEvents: any = {
      emitToCustomer: (customerId: string, event: string, payload: any) => {
        wsEvents.push({ customerId, event, payload });
      },
      emitToStore: (storeId: string, event: string, payload: any) => {
        wsEvents.push({ storeId, event, payload });
      },
    };
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => {
        notifCalls.push({ mode: 'dispatch', ...args });
      },
      createAndDispatchNotification: async (args: any) => {
        notifCalls.push({ mode: 'direct', ...args });
      },
    };

    const rentalsSvc = new RentalsService(
      mockRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      mockEvents,
      mockNotif,
    );

    const res = await rentalsSvc.cancelRentalBeforeHandover('11', { userId: '220', role: 'CUSTOMER' }, 'Đổi ý');
    assert.equal(approveCalled, false, 'Pre-handover cancel must NOT auto-approve payout before store owner confirms');
    assert.equal(res.depositRefund?.amount, 279_000);
    assert.equal(res.depositRefund?.status, 'PENDING_APPROVAL');
    assert.equal(wsEvents.length, 2);
    assert.equal(wsEvents[0].event, 'RENTAL_CANCELLED');
    assert.equal(wsEvents[1].storeId, '3');
    assert.equal(notifCalls.filter((n) => n.type === 'RENTAL_CANCELLED' || n.eventType === 'RENTAL_CANCELLED').length, 2);
    const storeNotif = notifCalls.find((n) => String(n.userId) === '330');
    assert.ok(storeNotif, 'Store owner must receive durable RENTAL_CANCELLED alert');
    assert.equal(storeNotif.data.refundAmount, 279_000);
    console.log('✓ cancelRentalBeforeHandover keeps PENDING_APPROVAL and notifies Customer + Store Owner');
  }

  // 3. handoverRental activates rental and emits RENTAL_ACTIVATED WS + notification
  {
    const wsEvents: Array<{ customerId: string; event: string; payload: any }> = [];
    const notifCalls: any[] = [];
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const mockRepo: any = {
      handoverRentalButtonsTx: async () => ({ handedOver: true }),
      findRentalById: async () => ({
        rentalId: BigInt(12),
        rentalCode: 'RNT-ACT-01',
        customerId: BigInt(33),
        status: 'ACTIVE',
        effectiveExpiresAt: expiresAt,
        customer: { userId: BigInt(330) },
      }),
    };
    const mockEvents: any = {
      emitToCustomer: (customerId: string, event: string, payload: any) => {
        wsEvents.push({ customerId, event, payload });
      },
      emitToStore: () => {},
    };
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => {
        notifCalls.push(args);
      },
    };

    const rentalsSvc = new RentalsService(
      mockRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      mockEvents,
      mockNotif,
    );

    await rentalsSvc.handoverRental('12', { userId: '9', role: 'SYSTEM_STAFF' });
    assert.equal(wsEvents.length, 1);
    assert.equal(wsEvents[0].event, 'RENTAL_HANDOVER_COMPLETED');
    assert.equal(wsEvents[0].payload.rentalCode, 'RNT-ACT-01');
    assert.equal(notifCalls.length, 1);
    assert.equal(notifCalls[0].eventType, 'RENTAL_ACTIVATED');
    console.log('✓ handoverRental emits RENTAL_HANDOVER_COMPLETED WS + RENTAL_ACTIVATED notification');
  }

  // 4. RentalExpiryCronService emits RENTAL_EXPIRING_SOON and RENTAL_OVERDUE with overdueDays
  {
    const wsEvents: Array<{ customerId: string; event: string; payload: any }> = [];
    const notifCalls: any[] = [];
    const now = Date.now();
    const soonDate = new Date(now + 2 * 24 * 60 * 60 * 1000);
    const overdueDate = new Date(now - 3 * 24 * 60 * 60 * 1000);

    const mockPrisma: any = {
      buttonRental: {
        findMany: async (args: any) => {
          if (args.where.status === 'ACTIVE') {
            return [
              {
                rentalId: BigInt(201),
                rentalCode: 'RNT-SOON-01',
                customerId: BigInt(44),
                status: 'ACTIVE',
                effectiveExpiresAt: soonDate,
                customer: { userId: BigInt(440) },
              },
            ];
          }
          if (args.where.status === 'EXPIRED') {
            return [
              {
                rentalId: BigInt(202),
                rentalCode: 'RNT-OVER-01',
                customerId: BigInt(45),
                status: 'EXPIRED',
                effectiveExpiresAt: overdueDate,
                customer: { userId: BigInt(450) },
              },
            ];
          }
          return [];
        },
      },
    };
    const mockEvents: any = {
      emitToCustomer: (customerId: string, event: string, payload: any) => {
        wsEvents.push({ customerId, event, payload });
      },
      emitToStore: () => {},
    };
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => {
        notifCalls.push(args);
      },
    };

    const cronSvc = new RentalExpiryCronService(mockPrisma, undefined, mockNotif, mockEvents);
    const soonRes = await cronSvc.processExpiringSoonRentals(50);
    const overdueRes = await cronSvc.processOverdueRentals(50);

    assert.equal(soonRes.notifiedCount, 1);
    assert.equal(overdueRes.notifiedCount, 1);

    const soonWs = wsEvents.find((e) => e.event === 'RENTAL_EXPIRING_SOON');
    const overdueWs = wsEvents.find((e) => e.event === 'RENTAL_OVERDUE');
    assert.ok(soonWs, 'RENTAL_EXPIRING_SOON WS should be emitted');
    assert.equal(soonWs!.payload.daysLeft, 2);
    assert.ok(overdueWs, 'RENTAL_OVERDUE WS should be emitted');
    assert.equal(overdueWs!.payload.overdueDays, 3);

    const soonNotif = notifCalls.find((n) => n.eventType === 'RENTAL_EXPIRING_SOON');
    const overdueNotif = notifCalls.find((n) => n.eventType === 'RENTAL_OVERDUE');
    assert.ok(soonNotif?.periodRef, 'periodRef deduplication key should be set');
    assert.equal(overdueNotif?.overdueDays, 3);
    console.log('✓ RentalExpiryCronService emits RENTAL_EXPIRING_SOON and RENTAL_OVERDUE with overdueDays');
  }

  // 5. refundStoreDepositTx validates 5 snapshot fields (requires accountName, IGNORES verification_status)
  {
    const encAcc = CryptoVaultUtil.encryptAccountNumber('1234567890');
    const accHash = CryptoVaultUtil.computeDeterministicAccountHash('1234567890');
    let returnUnverifiedRow = false;
    let updatedRefundArgs: any[] = [];

    const mockTxFactory = () => ({
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM users')) return [{ user_id: BigInt(5), role_code: 'STORE_OWNER' }];
        if (sql.includes('FROM store')) return [{ store_id: BigInt(3), owner_user_id: BigInt(5), status: 'ACTIVE' }];
        if (sql.includes('FROM button_rentals')) {
          return [{ rental_id: BigInt(99), rental_code: 'RNT-99', fulfillment_store_id: BigInt(3), customer_id: BigInt(22), status: 'CANCELLED', payment_method: 'PAYOS' }];
        }
        if (sql.includes('FROM deposit_refunds')) {
          return [{ refund_id: BigInt(77), refund_code: 'DRF-99', status: 'PENDING_APPROVAL', amount: 200000 }];
        }
        if (sql.includes('FROM rental_deposits')) {
          return [{ rental_id: BigInt(99), collected_amount: 200000, held_amount: 200000, refund_reserved_amount: 0 }];
        }
        if (sql.includes('FROM billing_payment_receipts')) return [];
        if (sql.includes('FROM customer_bank_accounts')) {
          return returnUnverifiedRow
            ? [{
                id: BigInt(10),
                bank_bin: '970415',
                account_number_encrypted: encAcc,
                account_number_hash: accHash,
                account_name: 'NGUYEN VAN A',
                account_number_masked: '******7890',
                verification_status: 'UNVERIFIED',
              }]
            : [{
                id: BigInt(10),
                bank_bin: '970415',
                account_number_encrypted: encAcc,
                account_number_hash: accHash,
                account_name: null,
                account_number_masked: '******7890',
                verification_status: 'UNVERIFIED',
              }];
        }
        return [];
      },
      $executeRawUnsafe: async (sql: string, ...args: any[]) => {
        if (sql.includes('UPDATE deposit_refunds')) updatedRefundArgs = args;
        return 1;
      },
      outboxEvent: { create: async () => ({ id: BigInt(1) }) },
      rentalAuditLog: { create: async () => ({}) },
    });

    const repo = new RentalsRepository({ $transaction: async (fn: any) => fn(mockTxFactory()) } as any);
    await assert.rejects(
      () => repo.refundStoreDepositTx(BigInt(3), BigInt(99), BigInt(5)),
      (err: any) => err?.getResponse?.()?.errorCode === 'REFUND_RECIPIENT_HOLDER_NAME_REQUIRED',
    );

    returnUnverifiedRow = true;
    const okRes = await repo.refundStoreDepositTx(BigInt(3), BigInt(99), BigInt(5));
    assert.equal(okRes.status, 'PENDING_PAYOUT');
    assert.equal(updatedRefundArgs[5], 'NGUYEN VAN A');
    console.log('✓ refundStoreDepositTx rejects missing accountName & accepts UNVERIFIED customer bank account');
  }

  // 6. Outbox recovery & store completion: pre-dispatch lookup failure stays retryable; timeout lock prevents dupes; reconciler recovers null providerReferenceId; refundStoreDeposit emits RENTAL_REFUND_PENDING
  {
    const encAcc = CryptoVaultUtil.encryptAccountNumber('9876543210');
    const accHash = CryptoVaultUtil.computeDeterministicAccountHash('9876543210');
    let createPayoutCount = 0;
    let savedProviderRef: string | null = null;
    let savedPayoutError: string | null = null;
    let confirmedTxCalled = false;
    let lookupAttempt = 0;

    const fakeRefundRow = {
      refundId: BigInt(88),
      refund_id: BigInt(88),
      refundCode: 'DRF-RECOVER-88',
      refund_code: 'DRF-RECOVER-88',
      rentalId: BigInt(55),
      customerId: BigInt(22),
      status: 'PENDING_PAYOUT',
      amount: 200000,
      providerReferenceId: null as string | null,
      provider_reference_id: null as string | null,
      payoutError: null as string | null,
      payout_error: null as string | null,
      recipientBin: '970415',
      recipient_bin: '970415',
      recipientAccountNumberEncrypted: encAcc,
      recipient_account_number_encrypted: encAcc,
      recipientAccountNumberHash: accHash,
      recipient_account_number_hash: accHash,
      recipientAccountHolderName: 'TRAN VAN B',
      recipient_account_holder_name: 'TRAN VAN B',
      recipientAccountNumberMasked: '******3210',
      recipient_account_number_masked: '******3210',
    };

    const mockPrisma: any = {
      $transaction: async (cb: any) =>
        cb({
          $queryRawUnsafe: async () => [{ ...fakeRefundRow, provider_reference_id: savedProviderRef, payout_error: savedPayoutError }],
        }),
      depositRefund: {
        findUnique: async () => ({
          ...fakeRefundRow,
          providerReferenceId: savedProviderRef,
          payoutError: savedPayoutError,
          customer: { userId: BigInt(201) },
          rental: {
            rentalId: BigInt(55),
            rentalCode: 'RNT-55',
            fulfillmentStoreId: BigInt(9),
            fulfillmentStore: { storeId: BigInt(9), name: 'Store 9', ownerUserId: BigInt(901) },
          },
        }),
        update: async ({ data }: any) => {
          if (data.providerReferenceId !== undefined) savedProviderRef = data.providerReferenceId;
          if (data.payoutError !== undefined) savedPayoutError = data.payoutError;
          return fakeRefundRow;
        },
      },
    };
    const mockRepo: any = {
      findPendingDepositRefundReconciliations: async () => [
        { ...fakeRefundRow, providerReferenceId: savedProviderRef, payoutError: savedPayoutError },
      ],
      confirmDepositRefundPayoutTx: async (_id: bigint, pRef: string) => {
        confirmedTxCalled = true;
        assert.equal(pRef, 'PAYOS-REC-88');
      },
      failDepositRefundPayoutTx: async () => {},
    };
    const payosMock: any = {
      getPayouts: async () => {
        lookupAttempt++;
        if (lookupAttempt === 1) throw new Error('Network ECONNRESET');
        if (lookupAttempt === 2) return { code: '00', data: { payouts: [] } };
        return {
          code: '00',
          data: {
            payouts: [{
              id: 'PAYOS-REC-88',
              referenceId: 'DRF-RECOVER-88',
              approvalState: 'COMPLETED',
              transactions: [{
                id: 'TXN-REC-88',
                referenceId: 'DRF-RECOVER-88',
                amount: 200000,
                toBin: '970415',
                toAccountNumber: '9876543210',
                state: 'COMPLETED',
              }],
            }],
          },
        };
      },
      createPayout: async () => {
        createPayoutCount++;
        // Simulate crash/missing data.id after dispatching to PayOS
        return { code: '00', data: {} };
      },
    };
    const notifLogs: any[] = [];
    const wsLogs: any[] = [];
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => { notifLogs.push(args); },
      createAndDispatchNotification: async (args: any) => { notifLogs.push(args); },
    };
    const mockEvents: any = {
      emitToCustomer: (cid: string, ev: string, payload: any) => wsLogs.push({ cid, ev, payload }),
      emitToStore: (sid: string, ev: string, payload: any) => wsLogs.push({ sid, ev, payload }),
    };

    const consumer = new OutboxConsumerService(mockPrisma, mockRepo, mockNotif, payosMock, undefined, mockEvents);

    // Attempt 0: lookup fails pre-dispatch -> should throw PRE_DISPATCH_HOLD without setting dispatch lock
    await assert.rejects(() =>
      (consumer as any).handleSingleEvent({ id: BigInt(1), event_type: 'DEPOSIT_REFUND_APPROVED', attempts: 0, status: 'PENDING', payload: { refundId: '88' } }),
    );
    assert.equal(createPayoutCount, 0);
    assert.ok(savedPayoutError?.startsWith('PRE_DISPATCH_HOLD:'));

    // Attempt 1 (attempts=1!): Since prior failure was pre-dispatch, createPayout IS allowed, marks PAYOS_DISPATCH_ATTEMPTED, then throws missing id
    await assert.rejects(() =>
      (consumer as any).handleSingleEvent({ id: BigInt(1), event_type: 'DEPOSIT_REFUND_APPROVED', attempts: 1, status: 'PENDING', payload: { refundId: '88' } }),
    );
    assert.equal(createPayoutCount, 1);
    assert.ok(savedPayoutError?.startsWith('PAYOS_DISPATCH_ATTEMPTED:'));

    // Reconciler picks up PENDING_PAYOUT missing providerReferenceId via refundCode lookup -> backfills & settles!
    const recRes = await consumer.reconcilePendingDepositRefunds(20);
    assert.equal(recRes.settled, 1);
    assert.equal(confirmedTxCalled, true);
    assert.equal(savedProviderRef, 'PAYOS-REC-88');

    // DEPOSIT_REFUND_COMPLETED notifies BOTH Customer (201) and Store Owner (901) and emits RENTAL_REFUNDED WS
    await (consumer as any).handleSingleEvent({ id: BigInt(2), event_type: 'DEPOSIT_REFUND_COMPLETED', payload: { refundId: '88', amount: 200000 } });
    assert.equal(notifLogs.some((n) => String(n.userId) === '201'), true);
    assert.equal(notifLogs.some((n) => String(n.userId) === '901'), true);
    assert.equal(wsLogs.filter((w) => w.ev === 'RENTAL_REFUNDED').length, 2);

    // refundStoreDeposit emits RENTAL_REFUND_PENDING when status === PENDING_PAYOUT
    const storeWs: string[] = [];
    const rentalsSvc = new RentalsService(
      {
        findRentalById: async () => null,
        refundStoreDepositTx: async () => ({
          alreadyProcessed: false, rentalId: '55', rentalCode: 'RNT-55', customerId: '22',
          refundId: '88', status: 'PENDING_PAYOUT', refundStatus: 'REFUND_PENDING', paymentStatus: 'REFUND_PENDING', amount: 200000,
        }),
      } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      { emitToStore: (_s: string, ev: string) => storeWs.push(ev), emitToCustomer: (_c: string, ev: string) => storeWs.push(ev) } as any,
    );
    await rentalsSvc.refundStoreDeposit('9', '55', undefined, { userId: '901' });
    assert.deepEqual(storeWs, ['RENTAL_REFUND_PENDING', 'RENTAL_REFUND_PENDING']);
    console.log('✓ Outbox recovery, null providerReferenceId reconciler, and Store/Customer REFUNDED sync verified');
  }

  console.log('All rental-bundle-refund-and-alerts tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
