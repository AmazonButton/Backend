import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { RentalsService } from '../src/rentals/rentals.service';
import { StoreCashService } from '../src/store-cash/store-cash.service';

async function runTests() {
  console.log('Running rental-store-pickup-and-sync.spec.ts...');

  // 1. CASH_STORE rental creation binds pickupStoreId, saves contact fields, returns chargeId, and notifies ONLY store A
  {
    const storeWs: Array<{ storeId: string; event: string; payload: any }> = [];
    const notifCalls: any[] = [];
    let capturedCreateArg: any = null;

    const mockRepo: any = {
      findRentalById: async () => null,
      findPackageById: async () => ({
        packageId: BigInt(1),
        packageName: 'Gói Cơ Bản',
        isActive: true,
        monthlyPrice: 15_000,
        depositFee: 200_000,
        buttonQuantity: 1,
      }),
      findActiveStoreById: async (storeId: bigint) => ({
        storeId,
        name: 'Cửa hàng A',
        code: 'STORE-A',
        phone: '0909000111',
        address: '123 Lê Lợi, Q1',
        ownerUserId: BigInt(501),
        status: 'ACTIVE',
      }),
      countCustomerPriorRentals: async () => 1,
      createRental: async (data: any) => {
        capturedCreateArg = data;
        return {
          rentalId: BigInt(88),
          rentalCode: data.rentalCode,
          customerId: data.customerId,
          packageId: data.packageId,
          fulfillmentStoreId: data.fulfillmentStoreId,
          fulfillmentStore: {
            storeId: BigInt(12),
            name: 'Cửa hàng A',
            code: 'STORE-A',
            phone: '0909000111',
            address: '123 Lê Lợi, Q1',
            ownerUserId: BigInt(501),
          },
          paymentMethod: data.paymentMethod,
          recipientName: data.recipientName,
          recipientPhone: data.recipientPhone,
          deliveryAddress: data.deliveryAddress,
          note: data.note,
          monthsRented: data.monthsRented,
          buttonQuantity: 1,
          totalRentAmount: data.totalRentAmount,
          depositAmount: data.depositAmount,
          startDate: data.startDate,
          endDate: data.endDate,
          status: 'PENDING_PAYMENT',
          initialCharge: {
            chargeId: BigInt(999),
            status: 'PENDING',
            totalAmount: 215_000,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      },
    };

    const mockEvents: any = {
      emitToStore: (storeId: string, event: string, payload: any) => {
        storeWs.push({ storeId, event, payload });
      },
    };
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => {
        notifCalls.push(args);
      },
    };

    const svc = new RentalsService(mockRepo, undefined, undefined, undefined, undefined, mockEvents, mockNotif);
    const res = await svc.createRentalContract('77', {
      packageId: 1,
      monthsRented: 1,
      paymentMethod: 'CASH_STORE',
      collectingStoreId: '12',
      recipientName: 'Nguyễn Văn A',
      recipientPhone: '0912345678',
      deliveryAddress: '456 Nguyễn Trãi',
      note: 'Khách đến quầy lúc 15h',
    });

    assert.equal(capturedCreateArg.fulfillmentStoreId, BigInt(12));
    assert.equal(capturedCreateArg.paymentMethod, 'CASH_STORE');
    assert.equal(res.pickupStoreId, '12');
    assert.equal(res.collectingStoreId, '12');
    assert.equal(res.paymentMethod, 'CASH_STORE');
    assert.equal(res.paymentStatus, 'PENDING_CASH');
    assert.equal(res.chargeId, '999');
    assert.equal(res.rentFeeAmount, 15_000);
    assert.equal(res.depositAmount, 200_000);
    assert.equal(res.totalPayableAmount, 215_000);
    assert.equal(res.recipientName, 'Nguyễn Văn A');
    assert.equal(res.pickupStore?.name, 'Cửa hàng A');

    assert.equal(storeWs.length, 1);
    assert.equal(storeWs[0].storeId, '12');
    assert.equal(storeWs[0].event, 'RENTAL_CASH_VISIT_CREATED');
    assert.equal(storeWs[0].payload.totalAmount, 215_000);
    assert.equal(notifCalls.length, 1);
    assert.equal(notifCalls[0].eventType, 'RENTAL_CASH_VISIT_CREATED');
    assert.equal(notifCalls[0].userId, BigInt(501));
    console.log('✓ CASH_STORE rental creation binds store A, returns chargeId + 215k breakdown, emits RENTAL_CASH_VISIT_CREATED');
  }

  // 2. BOLA: Store B cannot list Store A rentals via listStoreRentals
  {
    const mockRepo: any = {
      findRentalById: async () => null,
      findActiveStoreById: async (storeId: bigint) => ({ storeId, status: 'ACTIVE' }),
      listStoreRentals: async () => ({
        items: [],
        pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
      }),
    };
    const svc = new RentalsService(mockRepo);
    await assert.rejects(
      () => svc.listStoreRentals('12', { role: 'STORE_OWNER', userId: '900', storeId: '99' }, {}),
      (err: any) => err instanceof ForbiddenException,
    );
    const ok = await svc.listStoreRentals('12', { role: 'STORE_OWNER', userId: '501', storeId: '12' }, {});
    assert.equal(ok.pagination.total, 0);
    console.log('✓ GET /stores/:storeId/rentals enforces strict BOLA store isolation');
  }

  // 3. StoreCashService.collectCash emits RENTAL_CASH_COLLECTED + RENTAL_HANDOVER_COMPLETED (when IMMEDIATE)
  {
    const storeWs: any[] = [];
    const custWs: any[] = [];
    const notifs: any[] = [];

    const mockCashRepo: any = {
      collect: async () => ({
        idempotent: false,
        receipt: {
          id: BigInt(700),
          chargeId: BigInt(999),
          voucherId: BigInt(55),
          collectingStoreId: BigInt(12),
          amount: 215_000,
          createdAt: new Date(),
        },
        context: { customerUserId: '770', collectingStoreId: '12', affectedButtonIds: ['1'] },
      }),
    };
    const mockEvents: any = {
      emitToStore: (storeId: string, event: string, payload: any) => storeWs.push({ storeId, event, payload }),
      emitToCustomer: (customerId: string, event: string, payload: any) => custWs.push({ customerId, event, payload }),
    };
    const mockNotif: any = {
      dispatchRentalEventNotification: async (args: any) => notifs.push(args),
    };
    const mockPrisma: any = {
      buttonRental: {
        findUnique: async () => ({
          rentalId: BigInt(88),
          rentalCode: 'RNT-CASH-01',
          customerId: BigInt(77),
          paymentMethod: 'CASH_STORE',
          status: 'ACTIVE',
          customer: { userId: BigInt(770) },
          fulfillmentStore: { ownerUserId: BigInt(501) },
        }),
      },
    };

    const cashSvc = new StoreCashService(mockCashRepo, undefined, mockEvents, mockNotif, mockPrisma);
    const out = await cashSvc.collectCash('12', '88', { chargeId: '999', voucherToken: 'tok', handover: 'IMMEDIATE' } as any, { userId: '501', role: 'STORE_OWNER' });
    assert.equal(out.success, true);
    assert.deepEqual(storeWs.map((e) => e.event), ['RENTAL_CASH_COLLECTED', 'RENTAL_HANDOVER_COMPLETED']);
    assert.deepEqual(custWs.map((e) => e.event), ['RENTAL_CASH_COLLECTED', 'RENTAL_HANDOVER_COMPLETED']);
    assert.equal(notifs.length, 2);
    console.log('✓ StoreCashService.collectCash emits RENTAL_CASH_COLLECTED + RENTAL_HANDOVER_COMPLETED to store & customer');
  }

  console.log('All rental-store-pickup-and-sync tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
