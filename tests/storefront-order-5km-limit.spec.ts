import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DeliveryEligibilityService } from '../src/orders/delivery-eligibility.service';
import { OrdersService } from '../src/orders/orders.service';

async function runTests() {
  console.log('Running storefront-order-5km-limit.spec.ts...');

  const store = {
    storeId: BigInt(1),
    name: 'Shop A',
    latitude: 10.847263,
    longitude: 106.837227,
    address: 'The Origami S9.03',
  };

  // 1. Within 5km succeeds and passes deliverySnapshot to createStorefrontOrderTx
  {
    const mockPrisma: any = {};
    const fetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rows: [{ elements: [{ status: 'OK', distance: { value: 1850 } }] }],
      }),
    });
    const eligibility = new DeliveryEligibilityService(mockPrisma, undefined);
    (eligibility as any).mockFetcher = fetcher;

    let capturedPayload: any = null;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      findCustomerProfileByUserId: async () => null,
      createStorefrontOrderTx: async (payload: any) => {
        capturedPayload = payload;
        return {
          orderId: BigInt(900),
          orderCode: 'WEB-900',
          storeId: BigInt(1),
          totalAmount: 50_000,
          subtotalAmount: 50_000,
          shippingFee: 0,
          orderStatus: 'PENDING',
          paymentStatus: 'UNPAID',
          paymentMethod: 'COD',
          shippingRecipientName: payload.customerName,
          shippingPhone: payload.customerPhone,
          shippingAddress: payload.deliveryAddress,
          items: [],
          store: { storeId: BigInt(1), name: 'Shop A', phone: '0900000000' },
        };
      },
    };
    const mockEvents: any = { emitToStore: () => {}, emitToCustomer: () => {} };
    const svc = new OrdersService(mockRepo, undefined, mockEvents, undefined, undefined, undefined, undefined, eligibility);

    const res = await svc.createStorefrontOrder({
      storeId: '1',
      items: [{ productId: '10', quantity: 1 }],
      customerName: 'Tris',
      customerPhone: '0901234567',
      deliveryAddress: 'Vin Q9',
      paymentMethod: 'COD',
      latitude: 10.845,
      longitude: 106.84,
    });
    assert.equal(res.success, true);
    assert.equal(capturedPayload?.deliverySnapshot?.distanceMeters, 1850);
    assert.equal(capturedPayload?.deliverySnapshot?.deliveryDistanceSource, 'GOONG_DISTANCE_MATRIX_V2');
    console.log('✓ <= 5km storefront order allowed with deliverySnapshot');
  }

  // 2. > 5km throws 409 Conflict (ADDRESS_OUTSIDE_DELIVERY_AREA) before order creation
  {
    const fetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rows: [{ elements: [{ status: 'OK', distance: { value: 6200 } }] }],
      }),
    });
    const eligibility = new DeliveryEligibilityService({} as any, undefined);
    (eligibility as any).mockFetcher = fetcher;

    let txCalled = false;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      createStorefrontOrderTx: async () => { txCalled = true; },
    };
    const svc = new OrdersService(mockRepo, undefined, {} as any, undefined, undefined, undefined, undefined, eligibility);

    await assert.rejects(
      () =>
        svc.createStorefrontOrder({
          storeId: '1',
          items: [{ productId: '10', quantity: 1 }],
          customerName: 'Tris',
          customerPhone: '0901234567',
          deliveryAddress: 'Quận 1',
          paymentMethod: 'COD',
          latitude: 10.77,
          longitude: 106.7,
        }),
      (err: any) =>
        err instanceof ConflictException &&
        (err.getResponse() as any)?.errorCode === 'ADDRESS_OUTSIDE_DELIVERY_AREA',
    );
    assert.equal(txCalled, false);
    console.log('✓ > 5km storefront order rejected with 409 ADDRESS_OUTSIDE_DELIVERY_AREA');
  }

  // 3. Missing coordinates and no addressId throws 400 ADDRESS_COORDINATES_MISSING
  {
    const eligibility = new DeliveryEligibilityService({} as any);
    let txCalled = false;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      createStorefrontOrderTx: async () => { txCalled = true; },
    };
    const svc = new OrdersService(mockRepo, undefined, {} as any, undefined, undefined, undefined, undefined, eligibility);

    await assert.rejects(
      () =>
        svc.createStorefrontOrder({
          storeId: '1',
          items: [{ productId: '10', quantity: 1 }],
          customerName: 'Tris',
          customerPhone: '0901234567',
          deliveryAddress: 'No GPS',
          paymentMethod: 'COD',
        }),
      (err: any) =>
        err instanceof BadRequestException &&
        (err.getResponse() as any)?.errorCode === 'ADDRESS_COORDINATES_MISSING',
    );
    assert.equal(txCalled, false);
    console.log('✓ Missing coordinates rejected with 400 ADDRESS_COORDINATES_MISSING');
  }

  console.log('All storefront-order-5km-limit tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
