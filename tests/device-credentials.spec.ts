import 'reflect-metadata';
import { ForbiddenException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { DevicesController } from '../src/devices/devices.controller';
import { DevicesService } from '../src/devices/devices.service';

async function runDeviceCredentialsSuite() {
  console.log('\n================================================================');
  console.log('🔑 RUNNING DEVICE CREDENTIALS (GET /devices/:id/credentials) TDD');
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      passed++;
      console.log(`  ✔ \x1b[32m[PASS]\x1b[0m ${testName}`);
    } else {
      failed++;
      console.error(`  ✖ \x1b[31m[FAIL]\x1b[0m ${testName}`);
      if (detail) console.error(`    ↳ Detail: ${detail}`);
    }
  }

  // 1. Controller metadata & strict RBAC
  console.log('--- 1. DevicesController.getCredentials Metadata & RBAC ---');
  const method = (DevicesController.prototype as any).getCredentials;
  assert(typeof method === 'function', 'DevicesController.prototype.getCredentials exists');

  if (typeof method === 'function') {
    const pathMeta = Reflect.getMetadata(PATH_METADATA, method);
    const reqMethod = Reflect.getMetadata(METHOD_METADATA, method);
    const rolesMeta: string[] = Reflect.getMetadata(ROLES_KEY, method) || [];
    assert(pathMeta === ':id/credentials', `Route path is ":id/credentials" (got "${pathMeta}")`);
    assert(reqMethod === RequestMethod.GET, 'HTTP method is GET');
    assert(
      ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].every((r) => rolesMeta.includes(r)) &&
        !rolesMeta.includes('CUSTOMER') &&
        !rolesMeta.includes('STORE_OWNER'),
      'Only ADMIN, SUPER_ADMIN, SYSTEM_ADMIN, SYSTEM_STAFF are allowed in @Roles',
      `roles=${JSON.stringify(rolesMeta)}`,
    );
  }

  // 2. Service behavior
  console.log('\n--- 2. DevicesService.getDeviceCredentials Behavior ---');
  const fakeButton = {
    buttonId: 50n,
    deviceId: 'SOB-000050',
    buttonCode: 'BTN-000050',
    hmacSecret: 'sec_live_abcdef1234567890abcdef1234567890',
    status: 'UNASSIGNED',
    inventoryState: 'IN_PLATFORM_WAREHOUSE',
    storeId: 1n,
    customerId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockRepo: any = {
    findByIdentifier: async (id: string) => {
      if (id === 'SOB-000050' || id === '50') return fakeButton;
      return null;
    },
  };

  const service = new DevicesService(mockRepo, {} as any);
  assert(
    typeof (service as any).getDeviceCredentials === 'function',
    'DevicesService.prototype.getDeviceCredentials exists',
  );

  if (typeof (service as any).getDeviceCredentials === 'function') {
    // 2a. CUSTOMER & STORE_OWNER rejected
    for (const role of ['CUSTOMER', 'STORE_OWNER']) {
      let rejected = false;
      try {
        await (service as any).getDeviceCredentials('SOB-000050', { userId: 9n, role });
      } catch (err: any) {
        if (err instanceof ForbiddenException) rejected = true;
      }
      assert(rejected, `${role} is rejected with ForbiddenException`);
    }

    // 2b. Missing device -> NotFoundException
    let notFound = false;
    try {
      await (service as any).getDeviceCredentials('SOB-999999', { userId: 1n, role: 'ADMIN' });
    } catch (err: any) {
      if (err instanceof NotFoundException) notFound = true;
    }
    assert(notFound, 'Unknown deviceId throws NotFoundException');

    // 2c. ADMIN / SYSTEM_STAFF -> returns credentials & records audit log
    const creds = await (service as any).getDeviceCredentials('SOB-000050', {
      userId: 1n,
      role: 'SYSTEM_STAFF',
      fullName: 'Ops Tech',
    });
    assert(
      creds?.deviceId === 'SOB-000050' &&
        creds?.buttonCode === 'BTN-000050' &&
        creds?.hmacSecret === fakeButton.hmacSecret &&
        creds?.status === 'UNASSIGNED' &&
        creds?.inventoryState === 'IN_PLATFORM_WAREHOUSE',
      'SYSTEM_STAFF receives exact deviceId, buttonCode, hmacSecret, status, inventoryState',
    );

    const logs = await service.getAuditLogs('SOB-000050', { userId: 1n, role: 'ADMIN' });
    assert(
      logs.some((l: any) => l.action === 'CREDENTIALS_ACCESSED'),
      'Accessing credentials records CREDENTIALS_ACCESSED audit entry',
    );

    // 2d. Normal getById still strips hmacSecret
    const normalView = await service.getById('SOB-000050', { userId: 1n, role: 'ADMIN' });
    assert((normalView as any).hmacSecret === undefined, 'Standard GET /devices/:id still hides hmacSecret');
  }

  console.log('\n================================================================');
  console.log(`DEVICE CREDENTIALS TDD SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

runDeviceCredentialsSuite().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
