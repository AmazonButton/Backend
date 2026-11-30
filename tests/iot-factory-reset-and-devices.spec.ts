import 'reflect-metadata';
import assert from 'node:assert/strict';
import { ValidationPipe } from '@nestjs/common';
import { IotEventDto, IotEventType } from '../src/iot/dto/iot-event.dto';
import { IotService } from '../src/iot/iot.service';
import { DevicesService } from '../src/devices/devices.service';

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
  console.log('🧪 IOT FACTORY_RESET & DEVICE BATCH / ALLOCATION FIXES TESTS');
  console.log('================================================================\n');

  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });

  await test('1.1 IotEventDto accepts eventType=FACTORY_RESET', async () => {
    const dto = await pipe.transform(
      { requestId: 'req_reset_001', eventType: 'FACTORY_RESET' },
      { type: 'body', metatype: IotEventDto },
    );
    assert.equal(dto.eventType, IotEventType.FACTORY_RESET);
  });

  await test('1.2 IotService.handleEvent handles FACTORY_RESET atomically and emits DEVICE_FACTORY_RESET', async () => {
    let deletedProductsFor: any = null;
    let updatedButtonData: any = null;
    const emitted: Array<{ target: string; event: string; payload: any }> = [];

    const mockPrisma: any = {
      $transaction: async (cb: any) =>
        cb({
          buttonProduct: {
            deleteMany: async ({ where }: any) => {
              deletedProductsFor = where.buttonId;
            },
          },
          ioTButton: {
            update: async ({ data }: any) => {
              updatedButtonData = data;
              return {};
            },
          },
        }),
    };
    const mockOrdersService: any = {
      eventsGateway: {
        emitToStore: (_id: string, event: string, payload: any) => emitted.push({ target: 'store', event, payload }),
        emitToCustomer: (_id: string, event: string, payload: any) => emitted.push({ target: 'customer', event, payload }),
      },
    };
    const svc = new IotService(mockPrisma, mockOrdersService);
    const res: any = await svc.handleEvent(
      {
        buttonId: BigInt(54),
        deviceId: 'SOB-000054',
        storeId: BigInt(10),
        custodyStoreId: BigInt(10),
        customerId: BigInt(77),
      },
      { requestId: 'req_reset_001', eventType: IotEventType.FACTORY_RESET },
    );

    assert.equal(res.success, true);
    assert.equal(res.code, 'DEVICE_FACTORY_RESET_OK');
    assert.equal(res.data.inventoryState, 'ALLOCATED_TO_STORE');
    assert.equal(deletedProductsFor, BigInt(54));
    assert.equal(updatedButtonData.customerId, null);
    assert.equal(updatedButtonData.addressId, null);
    assert.equal(updatedButtonData.deployedTemplateId, null);
    assert.equal(updatedButtonData.customerChildLock, false);
    assert.equal(updatedButtonData.inventoryState, 'ALLOCATED_TO_STORE');
    assert.equal(emitted.filter((e) => e.event === 'DEVICE_FACTORY_RESET').length, 2);
  });

  await test('2.1 DevicesService.generateNextDeviceId skips existing SOB-xxxxxx IDs', async () => {
    const existing = new Set(['SOB-000003', 'SOB-000004']);
    const mockRepo: any = {
      count: async () => 2,
      findByDeviceId: async (id: string) => (existing.has(id) ? { deviceId: id } : null),
    };
    const svc = new DevicesService(mockRepo, {} as any);
    const nextId = await svc.generateNextDeviceId();
    assert.equal(nextId, 'SOB-000005');
  });

  await test('2.2 DevicesService.batchGenerateBlankDevices uses prefix and forwards model', async () => {
    const capturedDtos: any[] = [];
    const svc = new DevicesService({} as any, {} as any);
    (svc as any).registerDevice = async (dto: any) => {
      capturedDtos.push(dto);
      return { deviceId: `SOB-0000${capturedDtos.length}`, ...dto };
    };
    const res = await svc.batchGenerateBlankDevices({ count: 2, prefix: 'vip', model: 'ESP32-S3' }, { role: 'ADMIN' });
    assert.equal(res.count, 2);
    assert.ok(capturedDtos[0].buttonCode.startsWith('VIP-'));
    assert.equal(capturedDtos[0].model, 'ESP32-S3');
  });

  await test('2.3 DevicesService.bulkImport isolates row errors and returns per-row summary', async () => {
    const svc = new DevicesService({} as any, {} as any);
    (svc as any).registerDevice = async (dto: any) => {
      if (dto.deviceId === 'SOB-DUP') {
        throw new Error('Mã thiết bị SOB-DUP đã tồn tại');
      }
      return { deviceId: dto.deviceId };
    };
    const res = await svc.bulkImport(
      { rows: [{ deviceId: 'SOB-OK1' }, { deviceId: 'SOB-DUP' }, { deviceId: 'SOB-OK2' }] },
      { role: 'ADMIN', storeId: '1' },
    );
    assert.equal(res.count, 2);
    assert.equal(res.failedCount, 1);
    assert.equal(res.errors[0].rowIndex, 2);
    assert.equal(res.errors[0].deviceId, 'SOB-DUP');
  });

  await test('2.4 DevicesService STORE_OWNER scope includes custodyStoreId OR storeId', async () => {
    let capturedWhere: any = null;
    const mockRepo: any = {
      findMany: async (where: any) => {
        capturedWhere = where;
        return { items: [], total: 0, page: 1, pageSize: 20 };
      },
    };
    const svc = new DevicesService(mockRepo, {} as any);
    await svc.list({ role: 'STORE_OWNER', storeId: '15' }, {});
    assert.deepEqual(capturedWhere.OR, [{ custodyStoreId: BigInt(15) }, { storeId: BigInt(15) }]);
  });

  console.log(`\n📊 RESULTS: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
