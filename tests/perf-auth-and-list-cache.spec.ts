import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { ProductsService } from '../src/products/products.service';
import { OrdersService } from '../src/orders/orders.service';
import { DevicesService } from '../src/devices/devices.service';

function createMemoryCacheMock() {
  const store = new Map<string, any>();
  const getOrSetCalls: string[] = [];
  const invalidatedPrefixes: string[] = [];
  return {
    store,
    getOrSetCalls,
    invalidatedPrefixes,
    async getOrSet<T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> {
      getOrSetCalls.push(key);
      if (store.has(key)) return store.get(key);
      const val = await fn();
      store.set(key, val);
      return val;
    },
    async invalidatePrefix(prefix: string) {
      invalidatedPrefixes.push(prefix);
      for (const k of Array.from(store.keys())) {
        if (k.startsWith(prefix)) store.delete(k);
      }
    },
    async invalidateKey(key: string) {
      store.delete(key);
    },
  };
}

async function runTests() {
  console.log('Running perf-auth-and-list-cache.spec.ts...');

  // 1. JwtStrategy L1 user cache + live revokedToken check
  {
    JwtStrategy.clearUserCache();
    let revokedCalls = 0;
    let userCalls = 0;
    let lastUserFindArgs: any = null;
    let shouldRevoke = false;

    const mockPrisma: any = {
      revokedToken: {
        findUnique: async () => {
          revokedCalls++;
          return shouldRevoke ? { id: BigInt(1) } : null;
        },
      },
      user: {
        findUnique: async (args: any) => {
          userCalls++;
          lastUserFindArgs = args;
          return {
            userId: BigInt(10),
            email: 'owner@example.com',
            username: 'owner10',
            fullName: 'Store Owner',
            avatarUrl: null,
            status: 'ACTIVE',
            passwordChangedAt: null,
            tokensInvalidBefore: null,
            customerProfile: null,
            ownedStores: [{ storeId: BigInt(12), status: 'APPROVED' }],
            storeStaffs: [],
            platformMemberships: [],
          };
        },
      },
    };

    const strategy = new JwtStrategy(mockPrisma);
    const req = { headers: { authorization: 'Bearer test.jwt.token' } };
    const payload = { userId: '10', iat: Math.floor(Date.now() / 1000) };

    const u1 = await strategy.validate(req, payload);
    assert.equal(u1.userId, '10');
    assert.equal(u1.role, 'STORE_OWNER');
    assert.equal(revokedCalls, 1);
    assert.equal(userCalls, 1);
    assert.equal(Boolean(lastUserFindArgs?.select), true);
    assert.equal(lastUserFindArgs?.include, undefined);
    assert.equal(lastUserFindArgs?.select?.storeStaffs?.select?.store, undefined);

    // 2nd call hits L1 user cache -> 0 extra user.findUnique calls, still checks revokedToken
    const u2 = await strategy.validate(req, payload);
    assert.equal(u2.userId, '10');
    assert.equal(revokedCalls, 2);
    assert.equal(userCalls, 1);

    // Revoked token in DB still rejects immediately even with warm L1 user cache
    shouldRevoke = true;
    await assert.rejects(() => strategy.validate(req, payload), UnauthorizedException);
    assert.equal(revokedCalls, 3);
    assert.equal(userCalls, 1);

    // invalidateUserCache forces fresh user.findUnique
    shouldRevoke = false;
    JwtStrategy.invalidateUserCache('10');
    await strategy.validate(req, payload);
    assert.equal(userCalls, 2);
    console.log('✓ JwtStrategy L1 user cache + live revocation check');
  }

  // 2. ProductsService.list caches and isolates tenant scope
  {
    const cache = createMemoryCacheMock();
    let repoCalls = 0;
    const mockProductsRepo: any = {
      findMany: async () => {
        repoCalls++;
        return { items: [], total: 0, page: 1, pageSize: 1 };
      },
    };
    const svc = new ProductsService(mockProductsRepo, {} as any, {} as any, undefined, cache as any);

    await svc.list('12', { page: 1, pageSize: 1 }, { userId: '10', role: 'STORE_OWNER', storeId: '12' });
    await svc.list('12', { page: 1, pageSize: 1 }, { userId: '10', role: 'STORE_OWNER', storeId: '12' });
    assert.equal(repoCalls, 1);

    await svc.list('12', { page: 1, pageSize: 1 }, { userId: '20', role: 'CUSTOMER' });
    assert.equal(repoCalls, 2);
    console.log('✓ ProductsService.list cache hit + tenant isolation');
  }

  // 3. OrdersService.list caches and isolates tenant scope
  {
    const cache = createMemoryCacheMock();
    let repoCalls = 0;
    const mockOrdersRepo: any = {
      findPaginatedOrders: async () => {
        repoCalls++;
        return { orders: [], total: 0 };
      },
    };
    const svc = new OrdersService(
      mockOrdersRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      cache as any,
    );

    await svc.list({ userId: '10', role: 'STORE_OWNER', storeId: '12' }, { page: 1, pageSize: 15 });
    await svc.list({ userId: '10', role: 'STORE_OWNER', storeId: '12' }, { page: 1, pageSize: 15 });
    assert.equal(repoCalls, 1);

    await svc.list({ userId: '11', role: 'STORE_OWNER', storeId: '99' }, { page: 1, pageSize: 15 });
    assert.equal(repoCalls, 2);
    console.log('✓ OrdersService.list cache hit + tenant isolation');
  }

  // 4. DevicesService.list caches and isolates tenant scope
  {
    const cache = createMemoryCacheMock();
    let repoCalls = 0;
    const mockDevicesRepo: any = {
      findMany: async () => {
        repoCalls++;
        return { items: [], total: 0, page: 1, pageSize: 20 };
      },
    };
    const svc = new DevicesService(
      mockDevicesRepo,
      {} as any,
      undefined,
      cache as any,
    );

    await svc.list({ userId: '10', role: 'STORE_OWNER', storeId: '12' }, { page: 1, pageSize: 20 });
    await svc.list({ userId: '10', role: 'STORE_OWNER', storeId: '12' }, { page: 1, pageSize: 20 });
    assert.equal(repoCalls, 1);

    await svc.list({ userId: '11', role: 'STORE_OWNER', storeId: '99' }, { page: 1, pageSize: 20 });
    assert.equal(repoCalls, 2);
    console.log('✓ DevicesService.list cache hit + tenant isolation');
  }

  // 5. Cloudflare Worker failover splits fast read timeout (6.5s) vs safe mutation timeout (12s)
  {
    const workerPath = path.resolve(__dirname, '../cloudflare-worker/worker.js');
    const workerSource = fs.readFileSync(workerPath, 'utf8');
    assert.match(workerSource, /READ_FAILOVER_TIMEOUT_MS\s*=\s*6500\b/);
    assert.match(workerSource, /MUTATION_FAILOVER_TIMEOUT_MS\s*=\s*12000\b/);
    assert.match(workerSource, /request\.method\s*===\s*'GET'\s*\|\|\s*request\.method\s*===\s*'HEAD'/);
    assert.match(workerSource, /AbortSignal\.timeout\(upstreamTimeoutMs\)/);
    console.log('✓ Cloudflare Worker separates 6.5s GET/HEAD vs 12s mutation failover timeout');
  }

  console.log('All perf-auth-and-list-cache tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
