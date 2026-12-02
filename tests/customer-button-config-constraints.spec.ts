import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DevicesService } from '../src/devices/devices.service';

async function runTests() {
  console.log('Running customer-button-config-constraints.spec.ts...');

  const customerUser = { userId: '10', role: 'CUSTOMER', customerProfileId: '22' };
  const baseButton = {
    buttonId: BigInt(100),
    deviceId: 'DEV-100',
    buttonCode: 'BTN-100',
    buttonName: 'Nút Nước',
    status: 'ACTIVE',
    storeId: BigInt(1),
    customerId: BigInt(22),
    addressId: BigInt(300),
    store: { storeId: BigInt(1), name: 'Shop A', latitude: 10.77, longitude: 106.69 },
    customer: { customerId: BigInt(22), userId: BigInt(10), user: { fullName: 'Tris' } },
    buttonProducts: [],
  };

  // 1. Rejects non-ACTIVE button
  {
    const mockRepo: any = {
      findByIdentifier: async () => ({ ...baseButton, status: 'INACTIVE' }),
    };
    const svc = new DevicesService(mockRepo, {} as any);
    await assert.rejects(
      () => svc.customerUpdateConfig('100', { productId: '50' }, customerUser),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any)?.errorCode === 'DEVICE_NOT_ACTIVE',
    );
    console.log('✓ Non-ACTIVE button rejected (DEVICE_NOT_ACTIVE)');
  }

  // 2. Rejects changing storeId without productId (before calling remapStore)
  {
    let remapCalled = false;
    const mockRepo: any = {
      findByIdentifier: async () => baseButton,
      remapStore: async () => { remapCalled = true; },
    };
    const svc = new DevicesService(mockRepo, {} as any);
    await assert.rejects(
      () => svc.customerUpdateConfig('100', { storeId: '2' }, customerUser),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any)?.errorCode === 'PRODUCT_REQUIRED_ON_STORE_CHANGE',
    );
    assert.equal(remapCalled, false);
    console.log('✓ Store switch without productId rejected without calling remapStore');
  }

  // 3. Rejects changing storeId if customer is blocked by new store
  {
    let remapCalled = false;
    const mockRepo: any = {
      findByIdentifier: async () => baseButton,
      findActiveStoreById: async () => ({ storeId: BigInt(2), status: 'ACTIVE' }),
      remapStore: async () => { remapCalled = true; },
    };
    const mockOrdersRepo: any = {
      assertCustomerNotBlockedByStore: async () => {
        throw new ForbiddenException('Bạn đã bị cửa hàng này chặn đặt hàng');
      },
    };
    const svc = new DevicesService(mockRepo, {} as any, undefined, undefined, mockOrdersRepo);
    await assert.rejects(
      () => svc.customerUpdateConfig('100', { storeId: '2', productId: '99' }, customerUser),
      (err: any) => err instanceof ForbiddenException,
    );
    assert.equal(remapCalled, false);
    console.log('✓ Blocked customer rejected on store switch');
  }

  // 4. Rejects store switch if product does not belong to new store (no orphan remap)
  {
    let remapCalled = false;
    const mockRepo: any = {
      findByIdentifier: async () => baseButton,
      findActiveStoreById: async () => ({ storeId: BigInt(2), status: 'ACTIVE' }),
      findActiveProductInStore: async () => null,
      remapStore: async () => { remapCalled = true; },
    };
    const svc = new DevicesService(mockRepo, {} as any);
    await assert.rejects(
      () => svc.customerUpdateConfig('100', { storeId: '2', productId: '999' }, customerUser),
      (err: any) => err instanceof BadRequestException,
    );
    assert.equal(remapCalled, false);
    console.log('✓ Invalid productId for new store rejected before remapStore');
  }

  // 5. Rejects store switch if delivery address > 5000m
  {
    let remapCalled = false;
    const mockRepo: any = {
      findByIdentifier: async () => baseButton,
      findActiveStoreById: async () => ({ storeId: BigInt(2), status: 'ACTIVE', latitude: 10.9, longitude: 106.9 }),
      findActiveProductInStore: async () => ({ productId: BigInt(99), storeId: BigInt(2), status: 'ACTIVE' }),
      remapStore: async () => { remapCalled = true; },
    };
    const mockDelivery: any = {
      evaluateQuote: async () => ({
        eligible: false,
        distanceMeters: 7400,
        maxDistanceMeters: 5000,
        shippingFee: 0,
        reasonCode: 'ADDRESS_OUTSIDE_DELIVERY_AREA',
      }),
    };
    const svc = new DevicesService(mockRepo, {} as any, undefined, undefined, undefined, mockDelivery);
    await assert.rejects(
      () => svc.customerUpdateConfig('100', { storeId: '2', productId: '99' }, customerUser),
      (err: any) => err instanceof BadRequestException && (err.getResponse() as any)?.errorCode === 'ADDRESS_OUTSIDE_DELIVERY_AREA',
    );
    assert.equal(remapCalled, false);
    console.log('✓ Out-of-range delivery address (> 5km) rejected before remapStore');
  }

  // 6. Succeeds when all constraints pass and emits device:configured
  {
    let remappedTo: bigint | null = null;
    let assignedProducts: any[] = [];
    let emittedEvent = '';
    const mockRepo: any = {
      findByIdentifier: async () => ({
        ...baseButton,
        storeId: remappedTo ?? baseButton.storeId,
      }),
      findActiveStoreById: async (id: bigint) => ({ storeId: id, status: 'ACTIVE', name: 'Shop B' }),
      findActiveProductInStore: async (pid: bigint, sid: bigint) => ({ productId: pid, storeId: sid, status: 'ACTIVE' }),
      remapStore: async (_btnId: bigint, newStoreId: bigint) => { remappedTo = newStoreId; },
      setButtonProducts: async (_btnId: bigint, items: any[]) => { assignedProducts = items; },
    };
    const mockOrdersRepo: any = { assertCustomerNotBlockedByStore: async () => {} };
    const mockDelivery: any = {
      evaluateQuote: async () => ({
        eligible: true,
        distanceMeters: 1200,
        maxDistanceMeters: 5000,
        shippingFee: 0,
        reasonCode: null,
      }),
    };
    const mockEvents: any = {
      emitDeviceEvent: (_s: any, _c: any, event: string) => { emittedEvent = event; },
    };

    const svc = new DevicesService(mockRepo, mockEvents, undefined, undefined, mockOrdersRepo, mockDelivery);
    const res = await svc.customerUpdateConfig('100', { storeId: '2', productId: '99', quantity: 2 }, customerUser);
    assert.equal(remappedTo, BigInt(2));
    assert.equal(assignedProducts.length, 1);
    assert.equal(assignedProducts[0].productId, BigInt(99));
    assert.equal(assignedProducts[0].quantity, 2);
    assert.equal(res.storeId, '2');
    assert.equal(emittedEvent, 'device:configured');
    console.log('✓ Valid store + product switch remaps store, assigns product, and emits device:configured');
  }

  console.log('All customer-button-config-constraints tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
