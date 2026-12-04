import 'reflect-metadata';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../src/auth/auth.service';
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
  console.log('🧪 AUTH REFRESH 15s GRACE WINDOW & 2H ACCESS TOKEN TESTS');
  console.log('================================================================\n');

  const jwtService = new JwtService({ secret: 'test_secret_minimum_32_characters_long_123456' });

  await test('1.1 Concurrent refresh with recently rotated token succeeds within 15s grace window', async () => {
    const rawOld = 'old_refresh_token_abc123';
    const oldHash = crypto.createHash('sha256').update(rawOld).digest('hex');
    let isRevoked = false;
    let rotateCalls = 0;

    const mockUser = {
      userId: BigInt(42),
      email: 'user@test.com',
      username: 'user42',
      status: 'ACTIVE',
      tokensInvalidBefore: null,
      passwordChangedAt: null,
      roles: [{ role: { roleCode: 'CUSTOMER' } }],
      customerProfile: { customerId: BigInt(7) },
      ownedStores: [],
      storeStaffs: [],
    };

    const mockRepo: any = {
      findRefreshToken: async (h: string) => {
        if (h !== oldHash) return null;
        return {
          tokenHash: oldHash,
          userId: BigInt(42),
          isRevoked,
          createdAt: new Date(Date.now() - 10000),
          expiresAt: new Date(Date.now() + 86400000),
        };
      },
      findById: async () => mockUser,
      rotateRefreshToken: async () => {
        rotateCalls++;
        isRevoked = true;
      },
    };

    const cache = new DashboardCacheService();
    const svc = new AuthService({} as any, mockRepo, jwtService, {} as any, undefined, undefined, cache);

    const res1 = await svc.refresh(rawOld, undefined, undefined, 'refresh-idem-123456');
    assert.ok(res1.accessToken);
    assert.ok(res1.refreshToken);

    const decoded: any = jwtService.decode(res1.accessToken);
    const ttlSeconds = decoded.exp - decoded.iat;
    assert.equal(ttlSeconds, 7200, 'Default Access Token TTL should be 2h (7200s)');

    // Idempotent retry (same x-idempotency-key, e.g. Cloudflare Worker failover) returns cached rotation within 30s
    const idemReplay = await svc.refresh(rawOld, undefined, undefined, 'refresh-idem-123456');
    assert.equal(idemReplay.accessToken, res1.accessToken);
    assert.equal(idemReplay.refreshToken, res1.refreshToken);
    assert.equal(rotateCalls, 1, 'Grace hit must not rotate DB twice');

    // Strict single-use rotation: reusing rotated token without matching idempotencyKey returns 401
    await assert.rejects(() => svc.refresh(rawOld), (e: any) => e instanceof UnauthorizedException);
    await assert.rejects(() => svc.refresh(rawOld, undefined, undefined, 'different-idem-999'), (e: any) => e instanceof UnauthorizedException);
  });

  await test('1.2 Grace window still rejects when user is SUSPENDED or tokensInvalidBefore updated', async () => {
    const rawOld = 'old_refresh_token_revoked';
    const oldHash = crypto.createHash('sha256').update(rawOld).digest('hex');
    let isRevoked = false;
    let userStatus = 'ACTIVE';

    const mockRepo: any = {
      findRefreshToken: async (h: string) =>
        h === oldHash
          ? {
              tokenHash: oldHash,
              userId: BigInt(43),
              isRevoked,
              createdAt: new Date(Date.now() - 10000),
              expiresAt: new Date(Date.now() + 86400000),
            }
          : null,
      findById: async () => ({
        userId: BigInt(43),
        email: 'u43@test.com',
        username: 'u43',
        status: userStatus,
        tokensInvalidBefore: null,
        passwordChangedAt: null,
        roles: [{ role: { roleCode: 'CUSTOMER' } }],
        customerProfile: { customerId: BigInt(8) },
        ownedStores: [],
        storeStaffs: [],
      }),
      rotateRefreshToken: async () => {
        isRevoked = true;
      },
    };

    const svc = new AuthService({} as any, mockRepo, jwtService, {} as any);
    await svc.refresh(rawOld, undefined, undefined, 'idem-suspended-1234');

    userStatus = 'SUSPENDED';
    await assert.rejects(() => svc.refresh(rawOld, undefined, undefined, 'idem-suspended-1234'), (e: any) => e instanceof UnauthorizedException);
  });

  await test('1.3 Revoked token with NO grace cache entry throws 401', async () => {
    const rawOld = 'expired_grace_token';
    const oldHash = crypto.createHash('sha256').update(rawOld).digest('hex');
    const mockRepo: any = {
      findRefreshToken: async (h: string) =>
        h === oldHash
          ? {
              tokenHash: oldHash,
              userId: BigInt(44),
              isRevoked: true,
              createdAt: new Date(Date.now() - 60000),
              expiresAt: new Date(Date.now() + 86400000),
            }
          : null,
      findById: async () => ({
        userId: BigInt(44),
        status: 'ACTIVE',
        tokensInvalidBefore: null,
        passwordChangedAt: null,
        roles: [{ role: { roleCode: 'CUSTOMER' } }],
      }),
    };

    const svc = new AuthService({} as any, mockRepo, jwtService, {} as any);
    await assert.rejects(() => svc.refresh(rawOld), (e: any) => e instanceof UnauthorizedException);
  });

  console.log(`\n📊 RESULTS: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
