import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ValidationPipe } from '@nestjs/common';
import { StoreSubscriptionsRepository } from '../src/store-subscriptions/store-subscriptions.repository';
import { StoreSubscriptionsService } from '../src/store-subscriptions/store-subscriptions.service';
import { AdminStoreSubscriptionsOverviewQueryDto } from '../src/store-subscriptions/dto/admin-store-subscriptions-overview-query.dto';
import { AdminController } from '../src/admin/admin.controller';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';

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
  console.log('🧪 ADMIN STORE SUBSCRIPTIONS OVERVIEW TESTS');
  console.log('================================================================\n');

  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

  await test('1.1 DTO validates page, pageSize (<=100), search, filter=ALL|SUBSCRIBED|UNSUBSCRIBED', async () => {
    const dto = await pipe.transform(
      { page: '2', pageSize: '10', search: 'demo', filter: 'subscribed' },
      { type: 'query', metatype: AdminStoreSubscriptionsOverviewQueryDto },
    );
    assert.equal(dto.page, 2);
    assert.equal(dto.pageSize, 10);
    assert.equal(dto.search, 'demo');
    assert.equal(dto.filter, 'SUBSCRIBED');

    await assert.rejects(
      () =>
        pipe.transform(
          { filter: 'EXEMPT' },
          { type: 'query', metatype: AdminStoreSubscriptionsOverviewQueryDto },
        ),
      (err: any) =>
        err?.getStatus?.() === 400 && JSON.stringify(err?.getResponse?.() || {}).includes('filter'),
    );
  });

  await test('1.2 Batch query resolves running/trial/expired/none, separates paid vs trial in summary, and sets asOf', async () => {
    let findManyStoreCalls = 0;
    let findManySubCalls = 0;
    let countCall = 0;
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    const prisma: any = {
      store: {
        count: async () => {
          countCall++;
          if (countCall === 1) return 4; // totalStores
          if (countCall === 2) return 2; // subscribedStores
          return 1; // trialStores
        },
        findMany: async () => {
          findManyStoreCalls++;
          return [
            {
              storeId: 1n,
              name: 'Shop Paid',
              code: 'SHOP-1',
              status: 'ACTIVE',
              email: 'p@shop.vn',
              phone: '0901',
              owner: { fullName: 'Owner 1', email: 'o1@shop.vn', phone: '0901' },
            },
            {
              storeId: 2n,
              name: 'Shop Trial',
              code: 'SHOP-2',
              status: 'ACTIVE',
              email: null,
              phone: '0902',
              owner: { fullName: 'Owner 2', email: 'o2@shop.vn', phone: '0902' },
            },
            {
              storeId: 3n,
              name: 'Shop Expired',
              code: 'SHOP-3',
              status: 'ACTIVE',
              email: 'e@shop.vn',
              phone: '0903',
              owner: { fullName: 'Owner 3', email: 'o3@shop.vn', phone: '0903' },
            },
            {
              storeId: 4n,
              name: 'Shop None',
              code: 'SHOP-4',
              status: 'ACTIVE',
              email: 'n@shop.vn',
              phone: '0904',
              owner: { fullName: 'Owner 4', email: 'o4@shop.vn', phone: '0904' },
            },
          ];
        },
      },
      storeSubscription: {
        findMany: async () => {
          findManySubCalls++;
          return [
            {
              subscriptionId: 101n,
              storeId: 1n,
              status: 'ACTIVE',
              startDate: new Date(now - 5 * dayMs),
              endDate: new Date(now + 14 * dayMs),
              plan: {
                planId: 2n,
                planCode: 'PRO_MONTH',
                planName: 'Gói Pro',
                price: 199000,
                durationDays: 30,
                maxProducts: 500,
              },
            },
            {
              subscriptionId: 102n,
              storeId: 2n,
              status: 'ACTIVE',
              startDate: new Date(now - 2 * dayMs),
              endDate: new Date(now + 2 * dayMs),
              plan: {
                planId: 1n,
                planCode: 'TRIAL',
                planName: 'Gói dùng thử',
                price: 0,
                durationDays: 7,
                maxProducts: 50,
              },
            },
            {
              subscriptionId: 103n,
              storeId: 3n,
              status: 'EXPIRED',
              startDate: new Date(now - 40 * dayMs),
              endDate: new Date(now - 10 * dayMs),
              plan: {
                planId: 2n,
                planCode: 'PRO_MONTH',
                planName: 'Gói Pro',
                price: 199000,
                durationDays: 30,
                maxProducts: 500,
              },
            },
          ];
        },
      },
    };

    const repo = new StoreSubscriptionsRepository(prisma);
    const cacheService: any = {
      getOrSet: async (_k: string, _ttl: number, fn: () => Promise<any>) => fn(),
      set: async () => {},
      invalidatePrefix: async () => {},
    };
    const service = new StoreSubscriptionsService(repo, {} as any, cacheService);

    const result = await service.getAdminSubscriptionsOverview({
      page: 1,
      pageSize: 10,
      filter: 'ALL',
    });

    assert.equal(findManyStoreCalls, 1);
    assert.equal(findManySubCalls, 1);
    assert.ok(!Number.isNaN(Date.parse(result.data.asOf)));
    assert.deepEqual(result.data.summary, {
      totalStores: 4,
      subscribedStores: 2,
      unsubscribedStores: 2,
      paidStores: 1,
      trialStores: 1,
      exemptStores: 0,
    });
    assert.deepEqual(result.pagination, {
      page: 1,
      pageSize: 10,
      totalItems: 4,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
    });

    const [paid, trial, expired, none] = result.data.items;
    assert.equal(paid.statusCategory, 'SUBSCRIBED');
    assert.equal(paid.canListProducts, true);
    assert.equal(paid.isGrandfathered, false);
    assert.equal(paid.subscription?.isTrial, false);
    assert.ok((paid.subscription?.daysRemaining ?? 0) >= 14);

    assert.equal(trial.statusCategory, 'SUBSCRIBED');
    assert.equal(trial.email, 'o2@shop.vn');
    assert.equal(trial.subscription?.isTrial, true);
    assert.ok((trial.subscription?.daysRemaining ?? 0) >= 2);

    assert.equal(expired.statusCategory, 'UNSUBSCRIBED');
    assert.equal(expired.canListProducts, false);
    assert.equal(expired.listingStatusReason, 'SUBSCRIPTION_EXPIRED');
    assert.equal(expired.subscription?.isExpired, true);
    assert.equal(expired.subscription?.daysRemaining, 0);

    assert.equal(none.statusCategory, 'UNSUBSCRIBED');
    assert.equal(none.canListProducts, false);
    assert.equal(none.listingStatusReason, 'NO_SUBSCRIPTION');
    assert.equal(none.subscription, null);
  });

  await test('1.3 Bypasses cache when refresh=true and propagates DB errors instead of returning empty list', async () => {
    let getOrSetCalled = false;
    let setCalled = false;
    const cacheService: any = {
      getOrSet: async () => {
        getOrSetCalled = true;
      },
      set: async () => {
        setCalled = true;
      },
      invalidatePrefix: async () => {},
    };
    const prisma: any = {
      store: {
        count: async () => {
          throw new Error('DB_CONNECTION_LOST');
        },
        findMany: async () => [],
      },
      storeSubscription: { findMany: async () => [] },
    };

    const service = new StoreSubscriptionsService(
      new StoreSubscriptionsRepository(prisma),
      {} as any,
      cacheService,
    );

    await assert.rejects(
      () => service.getAdminSubscriptionsOverview({ page: 1, pageSize: 10, filter: 'ALL', refresh: 'true' }),
      /DB_CONNECTION_LOST/,
    );
    assert.equal(getOrSetCalled, false);
    assert.equal(setCalled, false);
  });

  await test('1.4 Enforces SUPER_ADMIN, SYSTEM_ADMIN, ADMIN roles on AdminController.getStoreSubscriptionsOverview', async () => {
    const roles = Reflect.getMetadata(
      ROLES_KEY,
      AdminController.prototype.getStoreSubscriptionsOverview,
    );
    assert.deepEqual(roles, ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN']);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests();
