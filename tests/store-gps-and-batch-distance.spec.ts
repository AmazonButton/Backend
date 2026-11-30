import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { UpdateOrderStatusDto } from '../src/orders/dto/update-order-status.dto';
import { StoresService } from '../src/stores/stores.service';
import { ProductsService } from '../src/products/products.service';
import { DeliveryEligibilityService } from '../src/orders/delivery-eligibility.service';
import { DashboardCacheService } from '../src/common/cache/dashboard-cache.service';

async function runTests() {
  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    try {
      await fn();
      console.log(`  ✔ [PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ✖ [FAIL] ${name} -> ${err?.message || err}`);
      failed++;
    }
  }

  console.log('\n================================================================');
  console.log('🧪 STORE GPS SYNC, CATALOG GPS, BATCH DISTANCE & L1 CACHE TESTS');
  console.log('================================================================\n');

  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  await test('1.1 UpdateOrderStatusDto allows 1000-char reason and rejects 1001-char reason', async () => {
    const okDto = await pipe.transform(
      { status: 'REJECTED', reason: 'A'.repeat(1000) },
      { type: 'body', metatype: UpdateOrderStatusDto },
    );
    assert.equal(okDto.reason?.length, 1000);

    await assert.rejects(
      () =>
        pipe.transform(
          { status: 'REJECTED', reason: 'A'.repeat(1001) },
          { type: 'body', metatype: UpdateOrderStatusDto },
        ),
      (err: any) => err instanceof BadRequestException,
    );
  });

  await test('2.1 StoresService.updateStoreMe rejects single-axis GPS and (0,0) null island', async () => {
    const svc = new StoresService({} as any, {
      findStoreByOwnerUserId: async () => ({ storeId: BigInt(7) }),
    } as any);

    await assert.rejects(
      () => svc.updateStoreMe({ userId: '1', storeId: '7' }, { latitude: 10.84 }),
      (err: any) => err instanceof BadRequestException,
    );

    await assert.rejects(
      () => svc.updateStoreMe({ userId: '1', storeId: '7' }, { latitude: 0, longitude: 0 }),
      (err: any) => err instanceof BadRequestException,
    );
  });

  await test('2.2 StoresService.updateStoreMe invalidates catalog/distance caches and emits STORE_UPDATED', async () => {
    const invalidatedPrefixes: string[] = [];
    const emitted: Array<{ event: string; payload: any }> = [];

    const mockRepo: any = {
      updateStore: async () => {},
      findStoreForMe: async () => ({
        storeId: BigInt(12),
        ownerUserId: BigInt(99),
        name: 'BE3 Coffee',
        code: 'BE3',
        email: 'be3@test.com',
        phone: '0900000000',
        address: 'BE3 Vinhomes',
        latitude: 10.844065,
        longitude: 106.845846,
        status: 'ACTIVE',
        commissionRate: 1.0,
        createdAt: new Date(),
        owner: { userId: BigInt(99), fullName: 'Owner', email: 'be3@test.com', phone: '0900000000' },
        wallet: null,
      }),
    };
    const mockCache: any = {
      invalidateKey: async () => {},
      invalidatePrefix: async (p: string) => {
        invalidatedPrefixes.push(p);
      },
    };
    const mockGateway: any = {
      emitGlobal: (event: string, payload: any) => emitted.push({ event, payload }),
    };

    const svc = new StoresService({} as any, mockRepo, mockCache, undefined, mockGateway);
    const res = await svc.updateStoreMe(
      { userId: '99', storeId: '12', role: 'STORE_OWNER' },
      { latitude: 10.844065, longitude: 106.845846 },
    );

    assert.equal(res.latitude, 10.844065);
    assert.equal(res.longitude, 106.845846);
    assert.ok(invalidatedPrefixes.includes('catalog:'));
    assert.ok(invalidatedPrefixes.includes('goong:dist:v2:s:12:'));
    assert.deepEqual(emitted, [{ event: 'STORE_UPDATED', payload: { storeId: '12' } }]);
  });

  await test('3.1 ProductsService.getStorefrontCatalog maps store.latitude/longitude as numbers or null and uses cache', async () => {
    let dbCalls = 0;
    const cache = new DashboardCacheService();
    const mockRepo: any = {
      findStorefrontCatalog: async () => {
        dbCalls++;
        return [
          {
            productId: BigInt(1),
            storeId: BigInt(10),
            productName: 'Cà phê sữa',
            productCode: 'CF-01',
            basePrice: 25000,
            inventory: { quantityOnHand: 20, reservedQuantity: 0 },
            images: [],
            store: {
              storeId: BigInt(10),
              name: 'BE3 Shop',
              code: 'BE3',
              address: 'Vinhomes Grand Park',
              phone: '0901234567',
              latitude: '10.844065',
              longitude: '106.845846',
            },
          },
          {
            productId: BigInt(2),
            storeId: BigInt(11),
            productName: 'Trà đào',
            productCode: 'TD-01',
            basePrice: 30000,
            inventory: { quantityOnHand: 10, reservedQuantity: 0 },
            images: [],
            store: {
              storeId: BigInt(11),
              name: 'No GPS Shop',
              code: 'NGPS',
              address: 'Unknown',
              phone: '0909999999',
              latitude: null,
              longitude: null,
            },
          },
        ];
      },
    };

    const svc = new ProductsService(mockRepo, {} as any, {} as any, undefined, cache);
    const first = await svc.getStorefrontCatalog({});
    const second = await svc.getStorefrontCatalog({});

    assert.equal(dbCalls, 1);
    assert.equal(first.length, 2);
    assert.equal(second.length, 2);
    assert.equal(first[0].store.latitude, 10.844065);
    assert.equal(first[0].store.longitude, 106.845846);
    assert.equal(first[1].store.latitude, null);
    assert.equal(first[1].store.longitude, null);
  });

  await test('4.1 DeliveryEligibilityService.checkBatchEligibility enforces 5000m boundary, unavailable GPS, and requestKey', async () => {
    const mockPrisma: any = {
      store: {
        findMany: async () => [
          { storeId: BigInt(1), latitude: 10.844065, longitude: 106.845846 },
          { storeId: BigInt(2), latitude: 10.85, longitude: 106.85 },
          { storeId: BigInt(3), latitude: 10.90, longitude: 106.90 },
          { storeId: BigInt(4), latitude: null, longitude: null },
        ],
      },
    };
    const svc = new DeliveryEligibilityService(mockPrisma);
    process.env.GOONG_API_KEY = process.env.GOONG_API_KEY || 'test-goong-key';
    (svc as any).mockFetcher = async (url: string) => {
      const meters = url.includes('10.844065') ? 4999 : url.includes('10.85') ? 5000 : 5001;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rows: [{ elements: [{ status: 'OK', distance: { value: meters } }] }],
        }),
      };
    };

    const res = await svc.checkBatchEligibility({
      storeIds: ['1', '2', '3', '4'],
      latitude: 10.841,
      longitude: 106.842,
      requestKey: 'loc-C',
    });

    assert.equal(res.requestKey, 'loc-C');
    assert.equal(res.maxDistanceMeters, 5000);
    const byId = new Map(res.results.map((r) => [r.storeId, r]));
    assert.equal(byId.get('1')?.eligible, true);
    assert.equal(byId.get('1')?.distanceMeters, 4999);
    assert.equal(byId.get('2')?.eligible, true);
    assert.equal(byId.get('2')?.distanceMeters, 5000);
    assert.equal(byId.get('3')?.eligible, false);
    assert.equal(byId.get('3')?.distanceMeters, 5001);
    assert.equal(byId.get('4')?.eligible, false);
    assert.equal(byId.get('4')?.distanceMeters, null);
    assert.equal(byId.get('4')?.distanceSource, 'UNAVAILABLE');
  });

  await test('4.2 DeliveryEligibilityService.checkBatchEligibility enforces addressId ownership (403)', async () => {
    const mockPrisma: any = {
      customerProfile: { findUnique: async () => ({ customerId: BigInt(10) }) },
      customerAddress: {
        findUnique: async () => ({
          addressId: BigInt(55),
          customerId: BigInt(999),
          latitude: 10.84,
          longitude: 106.84,
        }),
      },
    };
    const svc = new DeliveryEligibilityService(mockPrisma);
    await assert.rejects(
      () => svc.checkBatchEligibility({ user: { userId: '1' }, storeIds: ['1'], addressIdRaw: '55' }),
      (err: any) => err instanceof ForbiddenException,
    );
  });

  await test('5.1 DashboardCacheService serves L1 memory hits without extra Redis calls', async () => {
    const cache = new DashboardCacheService();
    let redisGetCalls = 0;
    let redisSetCalls = 0;
    (cache as any).redisClient = {
      get: async () => {
        redisGetCalls++;
        return JSON.stringify({ ok: true });
      },
      setex: async () => {
        redisSetCalls++;
      },
    };

    await cache.set('test:l1', { ok: true }, 60);
    const a = await cache.get('test:l1');
    const b = await cache.get('test:l1');
    assert.deepEqual(a, { ok: true });
    assert.deepEqual(b, { ok: true });
    assert.equal(redisSetCalls, 1);
    assert.equal(redisGetCalls, 0);
  });

  console.log(`\n📊 RESULTS: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
