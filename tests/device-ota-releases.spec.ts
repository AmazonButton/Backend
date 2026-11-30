import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException, NotFoundException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { DevicesController } from '../src/devices/devices.controller';
import { DevicesService } from '../src/devices/devices.service';
import * as DeviceDtos from '../src/devices/dto/devices.dto';

async function runOtaReleasesTddSuite() {
  console.log('\n================================================================');
  console.log('📡 RUNNING WEB OTA RELEASES (/devices/ota/releases) TDD SUITE');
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

  // 1. DTO Validation
  console.log('--- 1. CreateOtaReleaseDto Validation ---');
  const CreateOtaReleaseDtoCtor = (DeviceDtos as any).CreateOtaReleaseDto;
  assert(typeof CreateOtaReleaseDtoCtor === 'function', 'CreateOtaReleaseDto is exported from src/devices/dto/devices.dto.ts');

  if (typeof CreateOtaReleaseDtoCtor === 'function') {
    const validAll = plainToInstance<any, any>(CreateOtaReleaseDtoCtor, {
      version: '4.8.0-ESP32S3-OTA-TEST',
      binUrl: 'https://cdn.example.com/firmware/sob-4.8.0.bin',
      notes: 'Fix Wi-Fi reconnect',
      targetScope: 'ALL',
    });
    assert((await validate(validAll)).length === 0, 'Accepts valid ALL-scope OTA release DTO');

    const badUrl = plainToInstance<any, any>(CreateOtaReleaseDtoCtor, {
      version: '4.8.0',
      binUrl: 'ftp://invalid-scheme/fw.bin',
      targetScope: 'ALL',
    });
    assert((await validate(badUrl)).some((e) => e.property === 'binUrl'), 'Rejects non-HTTP(S) binUrl');

    const badScope = plainToInstance<any, any>(CreateOtaReleaseDtoCtor, {
      version: '4.8.0',
      binUrl: 'https://cdn.example.com/fw.bin',
      targetScope: 'RANDOM',
    });
    assert((await validate(badScope)).some((e) => e.property === 'targetScope'), 'Rejects invalid targetScope');
  }

  // 2. Controller metadata & RBAC
  console.log('\n--- 2. DevicesController OTA Endpoints Metadata & RBAC ---');
  const listMethod = (DevicesController.prototype as any).listOtaReleases;
  const createMethod = (DevicesController.prototype as any).createOtaRelease;
  const deleteMethod = (DevicesController.prototype as any).deleteOtaRelease;

  assert(typeof listMethod === 'function', 'DevicesController.prototype.listOtaReleases exists');
  assert(typeof createMethod === 'function', 'DevicesController.prototype.createOtaRelease exists');
  assert(typeof deleteMethod === 'function', 'DevicesController.prototype.deleteOtaRelease exists');

  if (typeof listMethod === 'function' && typeof createMethod === 'function' && typeof deleteMethod === 'function') {
    assert(Reflect.getMetadata(PATH_METADATA, listMethod) === 'ota/releases', 'GET path is "ota/releases"');
    assert(Reflect.getMetadata(METHOD_METADATA, listMethod) === RequestMethod.GET, 'listOtaReleases is GET');
    assert(Reflect.getMetadata(PATH_METADATA, createMethod) === 'ota/releases', 'POST path is "ota/releases"');
    assert(Reflect.getMetadata(METHOD_METADATA, createMethod) === RequestMethod.POST, 'createOtaRelease is POST');
    assert(Reflect.getMetadata(PATH_METADATA, deleteMethod) === 'ota/releases/:id', 'DELETE path is "ota/releases/:id"');
    assert(Reflect.getMetadata(METHOD_METADATA, deleteMethod) === RequestMethod.DELETE, 'deleteOtaRelease is DELETE');

    const postRoles: string[] = Reflect.getMetadata(ROLES_KEY, createMethod) || [];
    const delRoles: string[] = Reflect.getMetadata(ROLES_KEY, deleteMethod) || [];
    assert(
      ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].every((r) => postRoles.includes(r) && delRoles.includes(r)) &&
        !postRoles.includes('CUSTOMER') &&
        !delRoles.includes('STORE_OWNER'),
      'POST and DELETE OTA releases restricted to ADMIN/SUPER_ADMIN/SYSTEM_ADMIN/SYSTEM_STAFF',
    );
  }

  // 3. Service CRUD & Device Scoping
  console.log('\n--- 3. DevicesService OTA Releases Logic ---');
  const store: any[] = [];
  let seq = 1n;

  const mockRepo: any = {
    createOtaRelease: async (data: any) => {
      const row = {
        releaseId: seq++,
        active: true,
        revokedAt: null,
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      store.unshift(row);
      return row;
    },
    listOtaReleases: async (deviceId?: string) => {
      const activeOnly = store.filter((r) => r.active !== false);
      if (!deviceId) return activeOnly;
      const upper = deviceId.trim().toUpperCase();
      return activeOnly.filter(
        (r) => r.targetScope === 'ALL' || (r.targetScope === 'DEVICE' && r.targetDeviceId === upper),
      );
    },
    deleteOtaRelease: async (releaseId: bigint) => {
      const target = store.find((r) => r.releaseId === releaseId && r.active !== false);
      if (!target) return null;
      target.active = false;
      target.revokedAt = new Date();
      return target;
    },
  };

  const service = new DevicesService(mockRepo, {} as any);
  assert(typeof (service as any).createOtaRelease === 'function', 'DevicesService.createOtaRelease exists');
  assert(typeof (service as any).listOtaReleases === 'function', 'DevicesService.listOtaReleases exists');
  assert(typeof (service as any).deleteOtaRelease === 'function', 'DevicesService.deleteOtaRelease exists');

  if (typeof (service as any).createOtaRelease === 'function') {
    // 3a. targetScope=DEVICE without targetDeviceId -> BadRequestException
    let missingDeviceErr = false;
    try {
      await (service as any).createOtaRelease(
        {
          version: '4.8.0',
          binUrl: 'https://cdn.example.com/fw.bin',
          targetScope: 'DEVICE',
        },
        { userId: 1n, role: 'ADMIN', fullName: 'Admin' },
      );
    } catch (e: any) {
      if (e instanceof BadRequestException) missingDeviceErr = true;
    }
    assert(missingDeviceErr, 'Rejects DEVICE-scoped OTA release without targetDeviceId');

    // 3b. Publish ALL release & DEVICE-specific release
    const rAll = await (service as any).createOtaRelease(
      {
        version: '4.8.0',
        binUrl: 'https://cdn.example.com/all.bin',
        notes: 'Global update',
        targetScope: 'ALL',
      },
      { userId: 1n, role: 'ADMIN', fullName: 'Admin' },
    );
    const rDev = await (service as any).createOtaRelease(
      {
        version: '4.8.1-canary',
        binUrl: 'https://cdn.example.com/canary.bin',
        targetScope: 'DEVICE',
        targetDeviceId: 'sob-000050',
      },
      { userId: 2n, role: 'SYSTEM_STAFF', fullName: 'Staff' },
    );

    assert(
      rAll?.id === '1' && rAll?.active === true && rDev?.targetDeviceId === 'SOB-000050',
      'Normalizes targetDeviceId to uppercase, returns string id and active=true',
    );

    const for50 = await (service as any).listOtaReleases('SOB-000050');
    const for52 = await (service as any).listOtaReleases('SOB-000052');
    assert(for50.length === 2, 'Device SOB-000050 sees both ALL and SOB-000050 releases');
    assert(for52.length === 1 && for52[0].version === '4.8.0', 'Device SOB-000052 sees only ALL release');

    // 3c. Soft-revoke release (sets active=false & revokedAt) & missing/already-revoked release
    await (service as any).deleteOtaRelease('1');
    const afterDel = await (service as any).listOtaReleases();
    const rawRevoked = store.find((r) => r.releaseId === 1n);
    assert(
      afterDel.length === 1 &&
        afterDel[0].id === '2' &&
        rawRevoked?.active === false &&
        rawRevoked?.revokedAt instanceof Date,
      'deleteOtaRelease soft-revokes (active=false, revokedAt) and excludes from active list',
    );

    let alreadyRevokedErr = false;
    try {
      await (service as any).deleteOtaRelease('1');
    } catch (e: any) {
      if (e instanceof NotFoundException) alreadyRevokedErr = true;
    }
    assert(alreadyRevokedErr, 'Revoking an already-revoked release throws NotFoundException');

    let notFoundDel = false;
    try {
      await (service as any).deleteOtaRelease('999');
    } catch (e: any) {
      if (e instanceof NotFoundException) notFoundDel = true;
    }
    assert(notFoundDel, 'deleteOtaRelease throws NotFoundException for unknown id');
  }

  console.log('\n================================================================');
  console.log(`WEB OTA RELEASES TDD SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

runOtaReleasesTddSuite().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
