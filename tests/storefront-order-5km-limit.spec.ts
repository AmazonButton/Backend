import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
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

  // 2. > 5km storefront order (guest/direct coords) is ALLOWED and records distanceMeters
  {
    const fetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rows: [{ elements: [{ status: 'OK', distance: { value: 12400 } }] }],
      }),
    });
    const eligibility = new DeliveryEligibilityService({} as any, undefined);
    (eligibility as any).mockFetcher = fetcher;

    let capturedPayload: any = null;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      createStorefrontOrderTx: async (payload: any) => {
        capturedPayload = payload;
        return {
          orderId: BigInt(901),
          orderCode: 'WEB-901',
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
      deliveryAddress: 'Quận 1',
      paymentMethod: 'COD',
      latitude: 10.77,
      longitude: 106.7,
    });
    assert.equal(res.success, true);
    assert.equal(capturedPayload?.deliverySnapshot?.distanceMeters, 12400);
    console.log('✓ > 5km storefront order allowed with distanceMeters recorded');
  }

  // 3. Logged-in customer with saved addressId > 5km is ALLOWED, while other customer's addressId is 403
  {
    const mockPrisma: any = {
      customerAddress: {
        findUnique: async ({ where }: any) =>
          where.addressId === BigInt(55)
            ? { addressId: BigInt(55), customerId: BigInt(7), latitude: 10.77, longitude: 106.7 }
            : { addressId: BigInt(99), customerId: BigInt(888), latitude: 10.77, longitude: 106.7 },
      },
    };
    const fetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        rows: [{ elements: [{ status: 'OK', distance: { value: 9800 } }] }],
      }),
    });
    const eligibility = new DeliveryEligibilityService(mockPrisma, undefined);
    (eligibility as any).mockFetcher = fetcher;

    let capturedPayload: any = null;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      findCustomerProfileByUserId: async () => ({ customerId: BigInt(7) }),
      createStorefrontOrderTx: async (payload: any) => {
        capturedPayload = payload;
        return {
          orderId: BigInt(902),
          orderCode: 'WEB-902',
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

    const res = await svc.createStorefrontOrder(
      {
        storeId: '1',
        items: [{ productId: '10', quantity: 1 }],
        customerName: 'Tris',
        customerPhone: '0901234567',
        deliveryAddress: 'Saved Far Address',
        paymentMethod: 'COD',
        addressId: '55',
      },
      '7',
    );
    assert.equal(res.success, true);
    assert.equal(capturedPayload?.deliverySnapshot?.deliveryAddressId, BigInt(55));
    assert.equal(capturedPayload?.deliverySnapshot?.distanceMeters, 9800);

    await assert.rejects(
      () =>
        svc.createStorefrontOrder(
          {
            storeId: '1',
            items: [{ productId: '10', quantity: 1 }],
            customerName: 'Tris',
            customerPhone: '0901234567',
            deliveryAddress: 'Other Customer Address',
            paymentMethod: 'COD',
            addressId: '99',
          },
          '7',
        ),
      (err: any) => err instanceof ForbiddenException,
    );
    console.log('✓ Logged-in saved addressId > 5km allowed & BOLA ownership enforced');
  }

  // 4. Missing GPS coordinates for storefront order is ALLOWED (deliverySnapshot undefined)
  {
    const eligibility = new DeliveryEligibilityService({} as any);
    let capturedPayload: any = null;
    const mockRepo: any = {
      findStoreBasicById: async () => store,
      createStorefrontOrderTx: async (payload: any) => {
        capturedPayload = payload;
        return {
          orderId: BigInt(903),
          orderCode: 'WEB-903',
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
      deliveryAddress: 'No GPS',
      paymentMethod: 'COD',
    });
    assert.equal(res.success, true);
    assert.equal(capturedPayload?.deliverySnapshot, undefined);
    console.log('✓ Missing GPS coordinates allowed for regular storefront order');
  }

  console.log('All storefront-order-5km-limit tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
