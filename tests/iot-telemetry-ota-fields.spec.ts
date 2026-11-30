import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IotTelemetryDto } from '../src/iot/dto/iot-telemetry.dto';
import { IotService } from '../src/iot/iot.service';
import { DevicesService } from '../src/devices/devices.service';

async function runTelemetryOtaFieldsSuite() {
  console.log('\n================================================================');
  console.log('📶 RUNNING IOT TELEMETRY IP & FIRMWARE VERSION TDD SUITE');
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

  // 1. IotTelemetryDto validation (with forbidNonWhitelisted: true)
  console.log('--- 1. IotTelemetryDto ipAddress & firmwareVersion Validation ---');
  const legacyPayload = plainToInstance(IotTelemetryDto, { battery: 95, voltage: 4.1, rssi: -55 });
  assert((await validate(legacyPayload)).length === 0, 'Accepts legacy payload without ipAddress/firmwareVersion');

  const fullPayload = plainToInstance(IotTelemetryDto, {
    battery: 95,
    voltage: 4.1,
    rssi: -55,
    ipAddress: '192.168.1.42',
    firmwareVersion: '4.8.0-ESP32S3-OTA-TEST',
  });
  const fullErrors = await validate(fullPayload, { whitelist: true, forbidNonWhitelisted: true });
  assert(
    fullErrors.length === 0 &&
      (fullPayload as any).ipAddress === '192.168.1.42' &&
      (fullPayload as any).firmwareVersion === '4.8.0-ESP32S3-OTA-TEST',
    'Accepts and whitelists ipAddress & firmwareVersion in IotTelemetryDto',
    fullErrors.map((e) => `${e.property}: ${Object.values(e.constraints || {}).join(',')}`).join('; '),
  );

  const oversizedIp = plainToInstance(IotTelemetryDto, {
    battery: 90,
    ipAddress: 'x'.repeat(65),
  });
  assert(
    (await validate(oversizedIp)).some((e) => e.property === 'ipAddress'),
    'Rejects ipAddress longer than 64 characters',
  );

  // 2. IotService.handleTelemetry persists ipAddress & firmwareVersion
  console.log('\n--- 2. IotService.handleTelemetry Persistence ---');
  let capturedUpdateData: any = null;
  const mockPrisma: any = {
    ioTButton: {
      update: async ({ data }: any) => {
        capturedUpdateData = data;
        return data;
      },
    },
  };
  const iotService = new IotService(mockPrisma, {} as any);
  const res = await iotService.handleTelemetry(
    { buttonId: 52n, deviceId: 'SOB-000052', storeId: 1n, customerId: 2n },
    {
      battery: 88,
      voltage: 4.05,
      rssi: -61,
      ipAddress: '192.168.1.88',
      firmwareVersion: '4.8.0-ESP32S3-OTA-TEST',
    },
  );

  assert(
    capturedUpdateData?.batteryLevel === 88 &&
      capturedUpdateData?.ipAddress === '192.168.1.88' &&
      capturedUpdateData?.firmwareVersion === '4.8.0-ESP32S3-OTA-TEST',
    'handleTelemetry persists batteryLevel, ipAddress, and firmwareVersion onto iot_button',
    `captured=${JSON.stringify(capturedUpdateData)}`,
  );
  assert(
    res?.data?.ipAddress === '192.168.1.88' && res?.data?.firmwareVersion === '4.8.0-ESP32S3-OTA-TEST',
    'handleTelemetry returns ipAddress and firmwareVersion in response data',
  );

  // 3. DevicesService.formatButton exposes ipAddress & firmwareVersion
  console.log('\n--- 3. DevicesService.formatButton Exposes ipAddress & firmwareVersion ---');
  const mockDevicesRepo: any = {
    findByIdentifier: async () => ({
      buttonId: 52n,
      deviceId: 'SOB-000052',
      buttonCode: 'BTN-000052',
      hmacSecret: 'should-never-leak',
      status: 'ACTIVE',
      inventoryState: 'IN_CUSTOMER_CUSTODY',
      storeId: 1n,
      customerId: 2n,
      ipAddress: '192.168.1.88',
      firmwareVersion: '4.8.0-ESP32S3-OTA-TEST',
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  };
  const devicesService = new DevicesService(mockDevicesRepo, {} as any);
  const formatted = await devicesService.getById('SOB-000052', { userId: 1n, role: 'ADMIN' });
  assert(
    (formatted as any).ipAddress === '192.168.1.88' &&
      (formatted as any).firmwareVersion === '4.8.0-ESP32S3-OTA-TEST' &&
      (formatted as any).hmacSecret === undefined,
    'formatButton exposes ipAddress and firmwareVersion while keeping hmacSecret hidden',
    `ip=${(formatted as any).ipAddress}, fw=${(formatted as any).firmwareVersion}`,
  );

  console.log('\n================================================================');
  console.log(`IOT TELEMETRY OTA FIELDS TDD SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
}

runTelemetryOtaFieldsSuite().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
