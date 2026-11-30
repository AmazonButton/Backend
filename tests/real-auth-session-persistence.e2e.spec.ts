import 'dotenv/config';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

// Force real short 3s Access Token TTL BEFORE importing AppModule/AuthModule
process.env.JWT_ACCESS_EXPIRES_IN = '3s';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DISABLE_REDIS = 'true';

async function runRealE2E() {
  const { NestFactory } = await import('@nestjs/core');
  const { ValidationPipe } = await import('@nestjs/common');
  const { AppModule } = await import('../src/app.module');
  const { PrismaService } = await import('../src/prisma/prisma.service');

  console.log('\n================================================================');
  console.log('🔥 REAL E2E HTTP + POSTGRESQL SESSION PERSISTENCE TEST (3s TTL)');
  console.log('================================================================\n');

  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.listen(0, '127.0.0.1');
  const address: any = app.getHttpServer().address();
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
  const prisma = app.get(PrismaService);

  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const email = `e2e_session_${uniqueSuffix}@test.local`;
  const username = `e2e_sess_${uniqueSuffix}`;
  const password = 'TestPassword@2026!';
  let createdUserId: bigint | null = null;

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await prisma.user.create({
      data: {
        email,
        username,
        passwordHash,
        fullName: 'E2E Session Tester',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        customerProfile: { create: {} },
      },
    });
    createdUserId = user.userId;
    console.log(`  1. Created disposable test user #${createdUserId} (${email})`);

    // Step 1: Real HTTP Login
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const loginBody: any = await loginRes.json();
    assert.equal(loginRes.status, 200, `Expected 200 on login, got ${loginRes.status}`);
    const accessToken1 = loginBody.accessToken || loginBody.data?.accessToken;
    const refreshToken1 = loginBody.refreshToken || loginBody.data?.refreshToken;
    assert.ok(accessToken1 && refreshToken1, 'Login must return accessToken and refreshToken');

    const payload1 = JSON.parse(Buffer.from(accessToken1.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload1.exp - payload1.iat, 3, 'Access Token TTL must be 3s in this E2E run');
    console.log(`  2. Login OK (200) -> Access Token TTL = ${payload1.exp - payload1.iat}s, Refresh Token issued`);

    // Step 2: Immediate /auth/me succeeds
    const me1 = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken1}` },
    });
    assert.equal(me1.status, 200, 'Immediate /auth/me must return 200');
    console.log('  3. GET /auth/me with fresh Access Token -> 200 OK');

    // Step 3: Wait 4s in real time for Access Token to genuinely expire
    console.log('  4. Waiting 4.0s for Access Token to genuinely expire...');
    await new Promise((r) => setTimeout(r, 4000));

    const meExpired = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken1}` },
    });
    assert.equal(meExpired.status, 401, 'Expired Access Token must return 401');
    console.log('  5. GET /auth/me after 4s expiry -> 401 Unauthorized (as expected)');

    // Step 4: Silent refresh with Refresh Token
    const refreshRes1 = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refreshToken1 }),
    });
    const refreshBody1: any = await refreshRes1.json();
    assert.equal(refreshRes1.status, 200, `Expected 200 on refresh, got ${refreshRes1.status}`);
    const accessToken2 = refreshBody1.accessToken || refreshBody1.data?.accessToken;
    const refreshToken2 = refreshBody1.refreshToken || refreshBody1.data?.refreshToken;
    assert.ok(accessToken2 && refreshToken2 && refreshToken2 !== refreshToken1);
    console.log('  6. POST /auth/refresh -> 200 OK (rotated new Access Token + new Refresh Token)');

    // Step 5: Verify /auth/me works seamlessly with rotated Access Token
    const me2 = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken2}` },
    });
    assert.equal(me2.status, 200, '/auth/me with refreshed token must return 200');
    console.log('  7. GET /auth/me with refreshed Access Token -> 200 OK (Session preserved!)');

    // Step 6: Reusing old Refresh Token is strictly rejected (401)
    const reuseRes = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refreshToken1 }),
    });
    assert.equal(reuseRes.status, 401, 'Reusing rotated refresh token must return 401');
    console.log('  8. Reusing old Refresh Token -> 401 Unauthorized (Strict Single-Use Rotation OK)');

    // Step 7: Second refresh cycle with refreshToken2 succeeds
    const refreshRes2 = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: refreshToken2 }),
    });
    const refreshBody2: any = await refreshRes2.json();
    assert.equal(refreshRes2.status, 200, 'Second refresh cycle with refreshToken2 must return 200');
    const accessToken3 = refreshBody2.accessToken || refreshBody2.data?.accessToken;
    const me3 = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken3}` },
    });
    assert.equal(me3.status, 200, '/auth/me after 2nd refresh cycle must return 200');
    console.log('  9. Second refresh cycle + GET /auth/me -> 200 OK');

    console.log('\n🎉 REAL E2E SESSION PERSISTENCE TEST: ALL CHECKS PASSED!\n');
  } finally {
    if (createdUserId) {
      await prisma.refreshToken.deleteMany({ where: { userId: createdUserId } }).catch(() => {});
      await prisma.customerProfile.deleteMany({ where: { userId: createdUserId } }).catch(() => {});
      await prisma.user.deleteMany({ where: { userId: createdUserId } }).catch(() => {});
      console.log(`  🧹 Cleaned up disposable user #${createdUserId}`);
    }
    await app.close();
  }
}

runRealE2E().catch((err) => {
  console.error('❌ E2E TEST FAILED:', err);
  process.exit(1);
});
