import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BillingChargesService } from '../src/billing-charges/billing-charges.service';
import { RentalsService } from '../src/rentals/rentals.service';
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

  // 2. cancelRentalBeforeHandover auto-approves full refund (deposit + rent) & emits RENTAL_CANCELLED WS + notification
  {
    const wsEvents: Array<{ customerId: string; event: string; payload: any }> = [];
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
      approveDepositRefundTx: async (refundId: bigint) => {
        approveCalled = true;
        assert.equal(refundId, BigInt(77));
        return { status: 'PENDING_PAYOUT' };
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
    assert.equal(approveCalled, true);
    assert.equal(res.depositRefund?.amount, 279_000);
    assert.equal(res.depositRefund?.status, 'PENDING_PAYOUT');
    assert.equal(wsEvents.length, 1);
    assert.equal(wsEvents[0].event, 'RENTAL_CANCELLED');
    assert.equal(wsEvents[0].payload.refundAmount, 279_000);
    assert.equal(notifCalls.length, 1);
    assert.equal(notifCalls[0].eventType, 'RENTAL_CANCELLED');
    assert.equal(notifCalls[0].amount, 279_000);
    console.log('✓ cancelRentalBeforeHandover refunds deposit+rent and dispatches RENTAL_CANCELLED WS + notification');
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

  console.log('All rental-bundle-refund-and-alerts tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
