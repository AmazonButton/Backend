import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { DevicesService } from '../src/devices/devices.service';
import { RentalResponseDto } from '../src/rentals/dto/rental-response.dto';

async function runTests() {
  console.log('Running device-lifecycle-history.spec.ts...');

  const btn = {
    buttonId: 10n,
    deviceId: 'SOB-000010',
    buttonCode: 'SOB-000010',
    buttonName: 'Kit 9 Phím #10',
    inventoryState: 'IN_CUSTOMER_CUSTODY',
    status: 'ACTIVE',
    storeId: 20n,
    custodyStoreId: 20n,
    customerId: 102n,
    rentalId: 502n,
    store: { storeId: 20n, name: 'Cửa hàng B', code: 'STR-B' },
    custodyStore: { storeId: 20n, name: 'Cửa hàng B', code: 'STR-B' },
    customer: { customerId: 102n, user: { fullName: 'Khách Hai' } },
    createdAt: new Date('2026-12-01T00:00:00Z'),
  };

  const rawHistory = {
    movements: [
      {
        movementId: 1n,
        buttonId: 10n,
        sourceType: 'STORE',
        sourceStoreId: 10n,
        destType: 'CUSTOMER',
        destStoreId: null,
        rentalId: 501n,
        actorUserId: 901n,
        reason: 'Bàn giao khách 1',
        createdAt: new Date('2026-12-02T00:00:00Z'),
      },
      {
        movementId: 2n,
        buttonId: 10n,
        sourceType: 'CUSTOMER',
        sourceStoreId: 10n,
        destType: 'PLATFORM',
        destStoreId: null,
        rentalId: 501n,
        actorUserId: 902n,
        reason: 'Thu hồi về kho tổng',
        createdAt: new Date('2026-12-07T00:00:00Z'),
      },
      {
        movementId: 3n,
        buttonId: 10n,
        sourceType: 'STORE',
        sourceStoreId: 20n,
        destType: 'CUSTOMER',
        destStoreId: null,
        rentalId: 502n,
        actorUserId: 903n,
        reason: 'Bàn giao khách 2',
        createdAt: new Date(Date.now() - 48 * 3600 * 1000),
      },
    ],
    returns: [
      {
        returnId: 801n,
        returnCode: 'RET-501',
        rentalId: 501n,
        buttonId: 10n,
        status: 'RECEIVED',
        inspectionNote: 'Tốt (Mức A)',
        receivedAt: new Date('2026-12-07T00:00:00Z'),
        inspectedAt: new Date('2026-12-07T00:05:00Z'),
        createdAt: new Date('2026-12-06T20:00:00Z'),
        rental: null,
      },
    ],
    warrantyTickets: [],
    rentals: [
      {
        rentalId: 501n,
        rentalCode: 'RNT-501',
        status: 'RETURNED',
        fulfillmentStoreId: 10n,
        fulfillmentStore: { storeId: 10n, name: 'Cửa hàng A', code: 'STR-A' },
        customerId: 101n,
        customer: { phone: '0901111111', user: { fullName: 'Khách Một', phone: '0901111111' } },
        package: { packageName: 'Gói 250k' },
        startDate: new Date('2026-12-02T00:00:00Z'),
        returnedAt: new Date('2026-12-07T00:00:00Z'),
        createdAt: new Date('2026-12-01T12:00:00Z'),
      },
      {
        rentalId: 502n,
        rentalCode: 'RNT-502',
        status: 'ACTIVE',
        fulfillmentStoreId: 20n,
        fulfillmentStore: { storeId: 20n, name: 'Cửa hàng B', code: 'STR-B' },
        customerId: 102n,
        customer: { phone: '0902222222', user: { fullName: 'Khách Hai', phone: '0902222222' } },
        package: { packageName: 'Gói 250k' },
        startDate: new Date(Date.now() - 48 * 3600 * 1000),
        returnedAt: null,
        createdAt: new Date(Date.now() - 50 * 3600 * 1000),
      },
    ],
    stores: [
      { storeId: 10n, name: 'Cửa hàng A', code: 'STR-A' },
      { storeId: 20n, name: 'Cửa hàng B', code: 'STR-B' },
    ],
    users: [
      { userId: 901n, fullName: 'Chủ A', role: 'STORE_OWNER' },
      { userId: 902n, fullName: 'Staff Hệ Thống', role: 'SYSTEM_STAFF' },
      { userId: 903n, fullName: 'Chủ B', role: 'STORE_OWNER' },
    ],
  };

  const fakeRepo: any = {
    findByIdentifier: async () => btn,
    findLifecycleHistory: async () => rawHistory,
  };
  const service = new DevicesService(fakeRepo, {} as any, {} as any);

  // 1. SYSTEM_STAFF sees full multi-customer lifecycle (both 5 days returned + ~2 days active)
  const staffRes = await service.getDeviceLifecycleHistory('SOB-000010', { role: 'SYSTEM_STAFF', userId: '902' });
  assert.equal(staffRes.summary.totalUsageSessions, 2);
  assert.equal(staffRes.summary.uniqueCustomersCount, 2);
  assert.equal(staffRes.summary.totalMovements, 3);
  const s1 = staffRes.usageSessions.find((s) => s.rentalCode === 'RNT-501');
  const s2 = staffRes.usageSessions.find((s) => s.rentalCode === 'RNT-502');
  assert.ok(s1 && s1.customerName === 'Khách Một');
  assert.equal(s1.durationSeconds, 5 * 86400);
  assert.equal(s1.isOngoing, false);
  assert.ok(s2 && s2.customerName === 'Khách Hai' && s2.isOngoing === true);
  assert.ok(s2.durationSeconds >= 48 * 3600 - 5);

  // 2. STORE_OWNER A only sees store 10 history (BOLA isolation)
  const storeARes = await service.getDeviceLifecycleHistory('SOB-000010', { role: 'STORE_OWNER', userId: '901', storeId: '10' });
  assert.equal(storeARes.usageSessions.length, 1);
  assert.equal(storeARes.usageSessions[0].rentalCode, 'RNT-501');

  // 3. Unrelated Store C is blocked
  await assert.rejects(
    () => service.getDeviceLifecycleHistory('SOB-000010', { role: 'STORE_OWNER', userId: '999', storeId: '99' }),
    ForbiddenException,
  );

  // 4. Customer is blocked from viewing past customers of a button
  await assert.rejects(
    () => service.getDeviceLifecycleHistory('SOB-000010', { role: 'CUSTOMER', customerProfileId: '102' }),
    ForbiddenException,
  );

  // 5. RentalResponseDto exposes returnedAt
  const dto = RentalResponseDto.fromEntity({
    rentalId: 501n,
    rentalCode: 'RNT-501',
    customerId: 101n,
    status: 'RETURNED',
    returnedAt: new Date('2026-12-07T00:00:00Z'),
  });
  assert.ok(dto.returnedAt);

  console.log('PASS: device-lifecycle-history.spec.ts (all 5 checks passed)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
