import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { HttpAccessLoggerMiddleware } from '../src/common/middleware/http-access-logger.middleware';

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
  console.log('🧪 HTTP ACCESS LOGGER MIDDLEWARE TESTS');
  console.log('================================================================\n');

  await test('1.1 Skips logging fast 200 OK requests and sets X-Request-Id header', async () => {
    const mw = new HttpAccessLoggerMiddleware();
    const warns: string[] = [];
    const errors: string[] = [];
    (mw as any).logger = {
      warn: (m: string) => warns.push(m),
      error: (m: string) => errors.push(m),
    };

    const headers: Record<string, string> = {};
    const req: any = { method: 'GET', originalUrl: '/api/v1/orders?page=1', headers: {} };
    const res: any = Object.assign(new EventEmitter(), {
      statusCode: 200,
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
    });

    let nextCalled = false;
    mw.use(req, res, () => {
      nextCalled = true;
    });
    res.emit('finish');

    assert.equal(nextCalled, true);
    assert.ok(headers['X-Request-Id']);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);
  });

  await test('1.2 Logs 401 with requestId, userId/role and redacts sensitive query params (never logs Bearer token)', async () => {
    const mw = new HttpAccessLoggerMiddleware();
    const warns: string[] = [];
    const errors: string[] = [];
    (mw as any).logger = {
      warn: (m: string) => warns.push(m),
      error: (m: string) => errors.push(m),
    };

    const req: any = {
      method: 'GET',
      originalUrl: '/api/v1/orders?page=2&token=super_secret_jwt',
      headers: { 'x-request-id': 'req-fe-401', authorization: 'Bearer SECRET_ABC_123' },
      user: { userId: '42', role: 'STORE_OWNER' },
    };
    const res: any = Object.assign(new EventEmitter(), {
      statusCode: 401,
      setHeader: () => {},
    });

    mw.use(req, res, () => {});
    res.emit('finish');

    assert.equal(warns.length, 1);
    assert.equal(errors.length, 0);
    assert.ok(warns[0].includes('reqId=req-fe-401'));
    assert.ok(warns[0].includes('status=401'));
    assert.ok(warns[0].includes('user=42 role=STORE_OWNER'));
    assert.ok(warns[0].includes('token=[REDACTED]'));
    assert.equal(warns[0].includes('SECRET_ABC_123'), false);
    assert.equal(warns[0].includes('super_secret_jwt'), false);
  });

  await test('1.3 Logs 5xx via logger.error', async () => {
    const mw = new HttpAccessLoggerMiddleware();
    const warns: string[] = [];
    const errors: string[] = [];
    (mw as any).logger = {
      warn: (m: string) => warns.push(m),
      error: (m: string) => errors.push(m),
    };

    const req: any = { method: 'GET', originalUrl: '/api/v1/products?page=1&pageSize=1', headers: {} };
    const res: any = Object.assign(new EventEmitter(), {
      statusCode: 500,
      setHeader: () => {},
    });

    mw.use(req, res, () => {});
    res.emit('finish');

    assert.equal(warns.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('status=500'));
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests();
