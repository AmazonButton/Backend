import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { RentalsService } from '../src/rentals/rentals.service';
import { RentalsRepository } from '../src/rentals/rentals.repository';
import { RentalsController } from '../src/rentals/rentals.controller';
import { AdminRentalsController } from '../src/rentals/admin-rentals.controller';
import { StoreCashReceiptsController } from '../src/store-cash/store-cash.controller';
import { StoreCashRepository } from '../src/store-cash/store-cash.repository';
import { StoresService } from '../src/stores/stores.service';
import { invalidateRentalMutationCaches } from '../src/rentals/rental-cache-invalidation';
import { RentalResponseDto } from '../src/rentals/dto/rental-response.dto';
import { autoLinkPendingHandoverRentalInTx } from '../src/devices/auto-link-pending-rental.helper';

async function runTests() {
  console.log('Running rental-two-step-return-and-inspection.spec.ts...');

  const staffUser = { userId: '9', role: 'SYSTEM_STAFF' };

  // 1. GOOD condition settles direct cash REFUNDED at customer home without triggering PayOS payout
  {
    let approveCalled = false;
    const mockRepo: any = {
      confirmReturnReceiptTx: async (_id: bigint, _u: any, _note?: string, opts?: any) => {
        assert.equal(opts?.condition, 'GOOD');
        return {
          returnId: BigInt(1),
          status: 'RECEIVED',
          movementLogged: true,
          rentalCompleted: true,
          button: { buttonId: BigInt(5), customerId: null, rentalId: null, custodyStoreId: BigInt(2), inventoryState: 'ALLOCATED_TO_STORE', canOrder: false },
          depositRefund: { refundId: BigInt(10), rentalId: BigInt(3), amount: 200_000, deductionAmount: 0, status: 'REFUNDED', providerReferenceId: 'CASH_AT_CUSTOMER_REF-1' },
        };
      },
      approveDepositRefundTx: async () => {
        approveCalled = true;
        return { status: 'PENDING_PAYOUT' };
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const res = await svc.confirmReturnReceipt('1', staffUser, 'Nút còn nguyên vẹn', { condition: 'GOOD' });
    assert.equal(approveCalled, false);
    assert.equal(res.autoPayoutStatus, 'REFUNDED');
    assert.equal(res.depositRefund?.status, 'REFUNDED');
    assert.equal(res.depositRefund?.amount, 200_000);
    assert.equal(res.depositRefund?.deductionAmount, 0);
    assert.equal(res.depositRefund?.deductionPercent, 0);
    assert.equal(res.depositRefund?.refundPercent, 100);
    assert.equal(res.depositRefund?.damageCondition, 'GOOD');
    console.log('✓ Step 2 GOOD condition settles direct cash REFUNDED without PayOS payout');
  }

  // 2. MINOR_DAMAGE (30%) and SEVERE_DAMAGE (100%) compute exact deductionPercent, refundPercent & amount
  {
    const mockRepo: any = {
      confirmReturnReceiptTx: async (_id: bigint, _u: any, _note?: string, opts?: any) => {
        const pct = opts?.condition === 'MINOR_DAMAGE' ? 30 : 100;
        const deductionAmount = Math.round((200_000 * pct) / 100);
        return {
          returnId: BigInt(2),
          status: 'RECEIVED',
          movementLogged: true,
          rentalCompleted: true,
          button: { buttonId: BigInt(6), customerId: null, rentalId: null, custodyStoreId: BigInt(2), inventoryState: 'ALLOCATED_TO_STORE', canOrder: false },
          depositRefund: {
            refundId: BigInt(11),
            rentalId: BigInt(4),
            amount: 200_000 - deductionAmount,
            deductionAmount,
            status: 'REFUNDED',
            providerReferenceId: 'CASH_AT_CUSTOMER_REF-2',
          },
        };
      },
      findRentalById: async () => null,
    };

    const svc = new RentalsService(mockRepo);
    const minorRes = await svc.confirmReturnReceipt('2', staffUser, 'Trầy nhẹ', { condition: 'MINOR_DAMAGE' });
    assert.equal(minorRes.status, 'RECEIVED');
    assert.equal(minorRes.depositRefund?.amount, 140_000);
    assert.equal(minorRes.depositRefund?.deductionAmount, 60_000);
    assert.equal(minorRes.depositRefund?.deductionPercent, 30);
    assert.equal(minorRes.depositRefund?.refundPercent, 70);
    assert.equal(minorRes.depositRefund?.damageCondition, 'MINOR_DAMAGE');
    assert.equal(minorRes.depositRefund?.status, 'REFUNDED');
    console.log('✓ MINOR_DAMAGE (30%) computes 140k refund (70%) and marks REFUNDED');
  }

  // 3. RentalsRepository.confirmReturnReceiptTx directly records cash REFUNDED without outbox payout
  {
    let createdRefundData: any = null;
    let outboxCalled = false;
    let ledgerSettledArgs: any[] = [];
    let buttonUpdatePayload: any = null;
    let deletedButtonProductsFor: bigint | null = null;
    let movementData: any = null;
    const mockPrisma: any = {
      $transaction: async (cb: any) => {
        const tx: any = {
          $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('rental_returns')) {
              return [{ return_id: BigInt(10), rental_id: BigInt(20), button_id: BigInt(30), status: 'PENDING_RECEIPT', return_code: 'RET-10' }];
            }
            if (sql.includes('iot_button')) {
              return [{ button_id: BigInt(30), rental_id: BigInt(20) }];
            }
            if (sql.includes('rental_deposits')) {
              return [{ rental_id: BigInt(20), collected_amount: 200_000, held_amount: 200_000, refunded_amount: 0, deducted_amount: 0 }];
            }
            if (sql.includes('platform_memberships')) {
              return [{ membership_id: BigInt(1) }];
            }
            return [];
          },
          $executeRawUnsafe: async (_sql: string, ...args: any[]) => {
            ledgerSettledArgs = args;
            return 1;
          },
          buttonRental: {
            findUnique: async () => ({
              rentalId: BigInt(20),
              customerId: BigInt(7),
              fulfillmentStoreId: BigInt(2),
              buttonQuantity: 1,
              depositPerButton: 200_000,
              package: { buttonQuantity: 1 },
            }),
            update: async () => ({ status: 'RETURNED' }),
          },
          rentalReturn: {
            update: async () => ({ status: 'RECEIVED' }),
          },
          ioTButton: {
            update: async (args: any) => {
              buttonUpdatePayload = args.data;
              return { buttonId: BigInt(30), ...args.data };
            },
            count: async () => 0,
          },
          buttonProduct: {
            deleteMany: async (args: any) => {
              deletedButtonProductsFor = args.where.buttonId;
              return { count: 1 };
            },
          },
          deviceMovement: {
            create: async (args: any) => {
              movementData = args.data;
              return {};
            },
          },
          depositRefund: {
            findFirst: async () => null,
            create: async (args: any) => {
              createdRefundData = args.data;
              return { refundId: BigInt(99), ...args.data };
            },
          },
          outboxEvent: {
            create: async () => {
              outboxCalled = true;
              return {};
            },
          },
        };
        return cb(tx);
      },
    };

    const repo = new RentalsRepository(mockPrisma);
    const repoRes = await repo.confirmReturnReceiptTx(BigInt(10), staffUser, 'Vỡ vỏ nút 75%', {
      condition: 'SEVERE_DAMAGE',
      deductionPercent: 75,
    });
    assert.equal(outboxCalled, false);
    assert.equal(createdRefundData.status, 'REFUNDED');
    assert.equal(createdRefundData.amount, 50_000);
    assert.equal(createdRefundData.deductionAmount, 150_000);
    assert.equal(createdRefundData.providerReferenceId?.startsWith('CASH_AT_CUSTOMER_'), true);
    assert.deepEqual(ledgerSettledArgs.slice(0, 3), [200_000, 50_000, 150_000]);
    assert.equal(repoRes.rentalCompleted, true);
    assert.equal(buttonUpdatePayload.inventoryState, 'IN_PLATFORM_WAREHOUSE');
    assert.equal(buttonUpdatePayload.status, 'UNASSIGNED');
    assert.equal(buttonUpdatePayload.custodyStoreId, null);
    assert.equal(buttonUpdatePayload.deployedTemplateId, null);
    assert.equal(buttonUpdatePayload.installedAt, null);
    assert.equal(buttonUpdatePayload.customerChildLock, false);
    assert.equal(deletedButtonProductsFor, BigInt(30));
    assert.equal(movementData.destType, 'PLATFORM');
    assert.equal(movementData.destStoreId, null);
    console.log('✓ RentalsRepository.confirmReturnReceiptTx settles direct cash REFUNDED & factory-resets button to empty warehouse');
  }

  // 4. RentalResponseDto.fromEntity and RentalsService.listReturnRequests expose damage % and refund %
  {
    const dto = RentalResponseDto.fromEntity({
      rentalId: BigInt(20),
      rentalCode: 'RNT-20',
      customerId: BigInt(7),
      packageId: BigInt(1),
      monthsRented: 1,
      buttonQuantity: 1,
      totalRentAmount: 200_000,
      depositAmount: 200_000,
      status: 'RETURNED',
      paymentMethod: 'CASH_STORE',
      startDate: new Date(),
      endDate: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      buttons: [],
      payments: [],
      returns: [
        {
          returnId: BigInt(10),
          returnCode: 'RET-10',
          buttonId: BigInt(30),
          button: {
            buttonId: BigInt(30),
            deviceId: 'SOB-000030',
            buttonCode: 'BTN-030',
            buttonName: 'Nút Test',
          },
          status: 'RECEIVED',
          inspectionNote: 'Trầy xước nhẹ',
          createdAt: new Date(),
          receivedAt: new Date(),
          inspectedAt: new Date(),
        },
      ],
      refunds: [
        {
          refundId: BigInt(99),
          refundCode: 'REF-99',
          returnId: BigInt(10),
          amount: 140_000,
          deductionAmount: 60_000,
          status: 'REFUNDED',
          createdAt: new Date(),
          refundedAt: new Date(),
        },
      ],
    });
    assert.equal(dto.paymentStatus, 'PAID');
    assert.equal(dto.returns[0].deviceId, 'SOB-000030');
    assert.equal(dto.returns[0].buttonCode, 'BTN-030');
    assert.equal(dto.returns[0].damageCondition, 'MINOR_DAMAGE');
    assert.equal(dto.returns[0].deductionPercent, 30);
    assert.equal(dto.returns[0].refundPercent, 70);
    assert.equal(dto.returns[0].deductionAmount, 60_000);
    assert.equal(dto.returns[0].refundAmount, 140_000);
    assert.equal(dto.refunds[0].refundPercent, 70);
    assert.equal(dto.refunds[0].deductionPercent, 30);
    console.log('✓ RentalResponseDto exposes damageCondition, deductionPercent, refundPercent & refundAmount');
  }

  // 5. RentalsService.searchStoreRentalCustomers verifies store access & returns paginated active accounts
  {
    let capturedQuery: any = null;
    const mockRepo: any = {
      findRentalById: async () => null,
      verifyStoreRentalActorAccess: async (storeId: bigint, actorUserId: bigint) => {
        assert.equal(storeId, BigInt(67));
        assert.equal(actorUserId, BigInt(5));
      },
      searchActiveCustomerProfiles: async (q: any) => {
        capturedQuery = q;
        return {
          items: [
            {
              customerId: BigInt(101),
              phone: '0901234567',
              user: { fullName: 'Trần Tấn Phát', phone: '0901234567', email: 'phat@example.com', status: 'ACTIVE' },
            },
          ],
          total: 1,
          page: 1,
          pageSize: 5,
        };
      },
    };
    const svc = new RentalsService(mockRepo);
    const res = await svc.searchStoreRentalCustomers('67', { search: 'Phát', page: 1, pageSize: 5 }, { userId: '5' });
    assert.equal(capturedQuery.search, 'Phát');
    assert.equal(res.total, 1);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].storeId, '67');
    assert.equal(res.items[0].customerId, '101');
    assert.equal(res.items[0].fullName, 'Trần Tấn Phát');
    console.log('✓ RentalsService.searchStoreRentalCustomers returns scoped paginated customer accounts');
  }

  // 6. Standalone device without rental_id (BLE/QR/store-assigned) creates PENDING_RECEIPT return and receives cleanly without deposit
  {
    const updates: any[] = [];
    const createdReturns: any[] = [];
    const outboxEvents: any[] = [];
    const movements: any[] = [];
    const mockTx: any = {
      customerProfile: {
        findUnique: async () => ({ customerId: BigInt(77), userId: BigInt(501) }),
      },
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM iot_button')) {
          return [{
            button_id: BigInt(52),
            device_id: 'SOB-000052',
            button_code: 'BTN-574215',
            customer_id: BigInt(77),
            store_id: BigInt(8),
            custody_store_id: null,
            rental_id: null,
            installed_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000),
            inventory_state: 'IN_CUSTOMER_CUSTODY',
            status: 'ACTIVE',
          }];
        }
        if (sql.includes('FROM rental_returns')) {
          return [{
            return_id: BigInt(888),
            return_code: 'RET-STANDALONE-52',
            rental_id: null,
            button_id: BigInt(52),
            status: 'PENDING_RECEIPT',
          }];
        }
        if (sql.includes('FROM platform_memberships')) {
          return [{ membership_id: BigInt(1) }];
        }
        return [];
      },
      rentalReturn: {
        findFirst: async () => null,
        create: async ({ data }: any) => {
          const row = {
            returnId: BigInt(888),
            ...data,
            rental: null,
            button: { buttonId: BigInt(52), deviceId: 'SOB-000052', custodyStoreId: null, storeId: BigInt(8), customerId: BigInt(77) },
          };
          createdReturns.push(row);
          return row;
        },
        update: async ({ data }: any) => ({ returnId: BigInt(888), status: data.status }),
      },
      ioTButton: {
        update: async (args: any) => {
          updates.push(args);
          return {
            buttonId: BigInt(52),
            customerId: args.data.customerId ?? null,
            rentalId: args.data.rentalId ?? null,
            custodyStoreId: args.data.custodyStoreId ?? null,
            deployedTemplateId: args.data.deployedTemplateId ?? null,
            installedAt: args.data.installedAt ?? null,
            status: args.data.status,
            inventoryState: args.data.inventoryState,
            canOrder: args.data.canOrder,
          };
        },
      },
      buttonProduct: {
        deleteMany: async () => ({ count: 1 }),
      },
      outboxEvent: {
        create: async ({ data }: any) => {
          outboxEvents.push(data);
          return data;
        },
      },
      deviceMovement: {
        create: async ({ data }: any) => {
          movements.push(data);
          return data;
        },
      },
      rentalAuditLog: { create: async () => ({}) },
    };

    const repo = new RentalsRepository({ $transaction: async (fn: any) => fn(mockTx) } as any);
    const reqRes = await repo.createDeviceReturnRequestTx('SOB-000052', BigInt(501));
    assert.equal(reqRes.createdReturn.rentalId, null);
    assert.equal(reqRes.createdReturn.status, 'PENDING_RECEIPT');
    assert.equal(updates[0].data.inventoryState, 'RETURN_IN_TRANSIT');
    assert.equal(outboxEvents[0].payload.storeId, '8');

    const svc = new RentalsService({
      findRentalById: async () => null,
      listReturnRequestsPaginated: async () => ({
        items: [{
          returnId: BigInt(888),
          returnCode: 'RET-STANDALONE-52',
          rentalId: null,
          rental: null,
          buttonId: BigInt(52),
          button: {
            deviceId: 'SOB-000052',
            buttonCode: 'BTN-574215',
            buttonName: 'iuts',
            inventoryState: 'RETURN_IN_TRANSIT',
            store: { storeId: BigInt(8), name: 'Đại lý Nước & Gas Gia Định', code: 'GD' },
            customer: { user: { fullName: 'Mai Tài Phến', phone: '0909123456' } },
          },
          status: 'PENDING_RECEIPT',
          refunds: [],
          createdAt: new Date(),
        }],
        total: 1,
      }),
    } as any);
    const listed = await svc.listReturnRequests({ role: 'SYSTEM_STAFF', userId: '9' }, { status: 'PENDING_RECEIPT' });
    assert.equal(listed.items[0].rentalId, null);
    assert.equal(listed.items[0].customerName, 'Mai Tài Phến');
    assert.equal(listed.items[0].store?.name, 'Đại lý Nước & Gas Gia Định');

    const receiptRes = await repo.confirmReturnReceiptTx(
      BigInt(888),
      { role: 'SYSTEM_STAFF', userId: '9' },
      'Thiết bị hoạt động tốt',
    );
    assert.equal(receiptRes.status, 'RECEIVED');
    assert.equal(receiptRes.depositRefund, null);
    assert.equal(receiptRes.button.inventoryState, 'IN_PLATFORM_WAREHOUSE');
    assert.equal(receiptRes.button.status, 'UNASSIGNED');
    assert.equal(receiptRes.button.custodyStoreId, null);
    assert.equal(receiptRes.button.deployedTemplateId, null);
    assert.equal(receiptRes.button.installedAt, null);
    assert.equal(movements[0].destType, 'PLATFORM');
    assert.equal(movements[0].destStoreId, null);

    let upsertCalled = false;
    const readOnlyRepo = new RentalsRepository({
      rentalPackage: {
        findMany: async () => [{ packageId: BigInt(1), packageName: 'Gói tuỳ chỉnh', buttonQuantity: 2, isActive: true }],
        upsert: async () => { upsertCalled = true; return {}; },
      },
    } as any);
    const pkgs = await readOnlyRepo.listAvailablePackages();
    assert.equal(upsertCalled, false);
    assert.equal(pkgs.length, 1);
    console.log('✓ Standalone device return moves to IN_PLATFORM_WAREHOUSE & listAvailablePackages never hardcodes 1/3/5 packages');
  }

  // 7. BLE claim / QR pairing auto-links PENDING_HANDOVER rental at the same store & activates it cleanly (leaving standalone flow intact when none matches)
  {
    const noStoreRes = await autoLinkPendingHandoverRentalInTx({} as any, {
      buttonId: BigInt(410),
      customerId: BigInt(228),
      storeId: null,
      trigger: 'BLE_CLAIM',
    });
    assert.equal(noStoreRes, null);

    // No pending rental -> preserves standalone (rental_id stays null)
    const noMatchTx: any = {
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => { throw new Error('Should not execute update when no pending rental matches'); },
    };
    const standaloneRes = await autoLinkPendingHandoverRentalInTx(noMatchTx, {
      buttonId: BigInt(410),
      customerId: BigInt(228),
      storeId: BigInt(384),
      actorUserId: BigInt(999),
      trigger: 'BLE_CLAIM',
    });
    assert.equal(standaloneRes, null);

    // Single-button PENDING_HANDOVER rental -> binds iot_button.rental_id, activates button_rentals, logs HANDOVER_RENTAL
    const executedSqls: Array<{ sql: string; params: any[] }> = [];
    const auditLogs: any[] = [];
    const singleBtnTx: any = {
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM button_rentals')) {
          return [{ rental_id: BigInt(75), rental_code: 'RNT-1796441304878-585', status: 'PENDING_HANDOVER', button_quantity: 1 }];
        }
        if (sql.includes('COUNT(*)::int AS bound_count') || sql.includes('FROM iot_button')) {
          return [{ bound_count: 0 }];
        }
        return [];
      },
      $executeRawUnsafe: async (sql: string, ...params: any[]) => {
        executedSqls.push({ sql, params });
        return 1;
      },
      rentalAuditLog: {
        create: async ({ data }: any) => {
          auditLogs.push(data);
          return data;
        },
      },
    };
    const linkedSingle = await autoLinkPendingHandoverRentalInTx(singleBtnTx, {
      buttonId: BigInt(410),
      customerId: BigInt(228),
      storeId: BigInt(384),
      actorUserId: BigInt(2280),
      trigger: 'BLE_CLAIM',
    });
    assert.ok(linkedSingle);
    assert.equal(linkedSingle.rentalId, BigInt(75));
    assert.equal(linkedSingle.activated, true);
    assert.equal(executedSqls.some((q) => q.sql.includes('UPDATE iot_button') && q.sql.includes('rental_id')), true);
    const activateUpdate = executedSqls.find((q) => q.sql.includes('UPDATE button_rentals'));
    assert.ok(activateUpdate);
    assert.equal(activateUpdate.sql.includes("status = 'ACTIVE'"), true);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, 'HANDOVER_RENTAL');
    assert.equal(auditLogs[0].beforeState, 'PENDING_HANDOVER');
    assert.equal(auditLogs[0].afterState, 'ACTIVE');

    // Multi-button (2 buttons) package: 1st claim binds without premature activation; 2nd claim activates
    const multiLogs: any[] = [];
    const multiUpdates: string[] = [];
    const multiBtnTx = (boundCount: number): any => ({
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM button_rentals')) {
          return [{ rental_id: BigInt(80), rental_code: 'RNT-MULTI-2', status: 'PAID_PENDING_HANDOVER', button_quantity: 2 }];
        }
        if (sql.includes('COUNT(*)::int AS bound_count') || sql.includes('FROM iot_button')) {
          return [{ bound_count: boundCount }];
        }
        return [];
      },
      $executeRawUnsafe: async (sql: string) => {
        multiUpdates.push(sql);
        return 1;
      },
      rentalAuditLog: {
        create: async ({ data }: any) => {
          multiLogs.push(data);
          return data;
        },
      },
    });
    const firstClaim = await autoLinkPendingHandoverRentalInTx(multiBtnTx(0), {
      buttonId: BigInt(501),
      customerId: BigInt(228),
      storeId: BigInt(384),
      trigger: 'QR_PAIRING',
    });
    assert.equal(firstClaim?.activated, false);
    assert.equal(multiLogs.length, 0);

    const secondClaim = await autoLinkPendingHandoverRentalInTx(multiBtnTx(1), {
      buttonId: BigInt(502),
      customerId: BigInt(228),
      storeId: BigInt(384),
      trigger: 'QR_PAIRING',
    });
    assert.equal(secondClaim?.activated, true);
    assert.equal(multiLogs.length, 1);
    console.log('✓ autoLinkPendingHandoverRentalInTx binds PENDING_HANDOVER rental cleanly & preserves standalone pairing');
  }

  // 7. SYSTEM_STAFF read/lookup/preview allowed, while wallet-debiting createStoreRental & handover remain STORE_OWNER-only
  {
    const reflector = Reflect;
    const getRoles = (target: any) => reflector.getMetadata(ROLES_KEY, target) || [];

    for (const methodName of [
      'listStoreRentals',
      'searchStoreRentalCustomers',
      'lookupStoreCustomer',
      'getHandoverPreview',
    ] as const) {
      const roles = getRoles((StoreCashReceiptsController.prototype as any)[methodName]);
      assert.ok(roles.includes('SYSTEM_STAFF'), `${methodName} must allow SYSTEM_STAFF`);
    }
    for (const writeMethod of ['createStoreRental', 'handoverAndActivateStoreRental', 'refundStoreDeposit'] as const) {
      const roles = getRoles((StoreCashReceiptsController.prototype as any)[writeMethod]);
      assert.deepEqual(roles, ['STORE_OWNER'], `${writeMethod} must remain strictly STORE_OWNER-only`);
    }

    const adminClassRoles = getRoles(AdminRentalsController);
    assert.ok(!adminClassRoles.includes('SYSTEM_STAFF'), 'AdminRentalsController class-level must NOT expose mutations to SYSTEM_STAFF');
    const adminListRoles = getRoles(AdminRentalsController.prototype.listAllRentals);
    assert.ok(adminListRoles.includes('SYSTEM_STAFF'), 'GET /admin/rentals must allow SYSTEM_STAFF');

    const mockAccessPrisma: any = {
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM users')) return [{ user_id: BigInt(9) }];
        if (sql.includes('FROM store')) return [{ store_id: BigInt(384), owner_user_id: BigInt(10), status: 'ACTIVE' }];
        if (sql.includes('FROM platform_memberships')) return [{ membership_id: BigInt(1), role_code: 'SYSTEM_STAFF' }];
        return [];
      },
      buttonRental: {
        findUnique: async () => ({
          rentalId: BigInt(42),
          fulfillmentStoreId: BigInt(384),
          customerId: BigInt(228),
          buttonQuantity: 1,
          depositAmount: 250000,
          totalRentAmount: 0,
          status: 'PENDING_HANDOVER',
          package: {},
        }),
      },
      ioTButton: {
        findMany: async () => [],
        count: async () => 0,
      },
    };
    const accessRepo = new RentalsRepository(mockAccessPrisma);
    const readRes = await accessRepo.verifyStoreRentalActorAccess(BigInt(384), BigInt(9), {
      allowSystemStaffRead: true,
      actorRole: 'SYSTEM_STAFF',
    });
    assert.equal(readRes.actorRole, 'SYSTEM_STAFF');

    await assert.rejects(
      () => accessRepo.verifyStoreRentalActorAccess(BigInt(384), BigInt(9)),
      ForbiddenException,
    );

    const previewRepo = new StoreCashRepository(mockAccessPrisma);
    const preview = await previewRepo.getHandoverPreview(BigInt(384), BigInt(42), BigInt(9), ['SYSTEM_STAFF']);
    assert.equal(preview.rentalId, '42');
    console.log('✓ SYSTEM_STAFF read/lookup/preview & GET /admin/rentals isolated cleanly from store wallet writes');
  }

  // 8. Return requests strictly require >= 72 hours (3 days) usage on both rental & standalone device flows
  {
    const seventyOneHoursAgo = new Date(Date.now() - 71 * 60 * 60 * 1000);
    const seventyThreeHoursAgo = new Date(Date.now() - 73 * 60 * 60 * 1000);
    let rentalStartDate = seventyOneHoursAgo;
    let standaloneInstalledAt = seventyOneHoursAgo;

    const mock72hTx: any = {
      customerProfile: {
        findUnique: async () => ({ customerId: BigInt(77), userId: BigInt(501) }),
      },
      $queryRawUnsafe: async (sql: string) => {
        if (sql.includes('FROM iot_button') && sql.includes('FOR UPDATE')) {
          return [{
            button_id: BigInt(91),
            device_id: 'SOB-000091',
            button_code: 'SOB-000091',
            customer_id: BigInt(77),
            store_id: BigInt(8),
            custody_store_id: null,
            rental_id: sql.includes('button_id = $1') ? BigInt(300) : null,
            installed_at: standaloneInstalledAt,
            created_at: standaloneInstalledAt,
            inventory_state: 'IN_CUSTOMER_CUSTODY',
          }];
        }
        if (sql.includes('FROM button_rentals')) {
          return [{
            rental_id: BigInt(300),
            customer_id: BigInt(77),
            fulfillment_store_id: BigInt(8),
            status: 'ACTIVE',
            start_date: rentalStartDate,
            created_at: rentalStartDate,
          }];
        }
        return [];
      },
      rentalReturn: {
        findFirst: async () => null,
        create: async ({ data }: any) => ({ returnId: BigInt(999), returnCode: 'RET-72H', ...data }),
      },
      ioTButton: { update: async () => ({}) },
      buttonProduct: { deleteMany: async () => ({ count: 0 }) },
      outboxEvent: { create: async () => ({}) },
      deviceMovement: { create: async () => ({}) },
      rentalAuditLog: { create: async () => ({}) },
    };
    const repo72h = new RentalsRepository({ $transaction: async (fn: any) => fn(mock72hTx) } as any);

    await assert.rejects(
      () => repo72h.createReturnRequestTx(BigInt(300), BigInt(91)),
      (err: any) => err instanceof BadRequestException && /tối thiểu 3 ngày/i.test(err.message),
    );
    await assert.rejects(
      () => repo72h.createDeviceReturnRequestTx('SOB-000091', BigInt(501)),
      (err: any) => err instanceof BadRequestException && /tối thiểu 3 ngày/i.test(err.message),
    );

    rentalStartDate = seventyThreeHoursAgo;
    standaloneInstalledAt = seventyThreeHoursAgo;
    const allowedRentalRet = await repo72h.createReturnRequestTx(BigInt(300), BigInt(91));
    assert.equal(allowedRentalRet.status, 'PENDING_RECEIPT');
    const allowedDeviceRet = await repo72h.createDeviceReturnRequestTx('SOB-000091', BigInt(501));
    assert.equal(allowedDeviceRet.createdReturn.status, 'PENDING_RECEIPT');
    console.log('✓ 72-hour minimum usage enforced cleanly on both rental and device return flows');
  }

  // 9. Remote PayOS rental endpoints (POST /rentals/order, POST /rentals/:id/payment-requests) & Admin cancel emit
  {
    const adminEmits: any[] = [];
    const mockRentalsRepo: any = {
      findRentalById: async (id: bigint) => ({
        rentalId: id,
        rentalCode: 'RNT-REMOTE-1',
        customerId: BigInt(77),
        paymentMethod: 'PAYOS',
        depositAmount: 250000,
        totalRentAmount: 0,
        status: id === BigInt(101) ? 'PENDING_PAYMENT' : 'PENDING_HANDOVER',
        customer: { userId: BigInt(501) },
      }),
      findInitialChargeByRentalId: async () => null,
      createRentalPaymentTransaction: async (data: any) => ({ paymentTransactionId: BigInt(55), ...data }),
      cancelRentalBeforeHandoverTx: async () => ({
        alreadyCancelled: false,
        cancelledLinkIds: [],
        depositRefund: { refundId: BigInt(77), amount: 250000, status: 'PENDING_APPROVAL' },
        rental: {
          rentalId: BigInt(102),
          rentalCode: 'RNT-REMOTE-2',
          customerId: BigInt(77),
          fulfillmentStoreId: null,
          paymentMethod: 'PAYOS',
          totalRentAmount: 0,
          status: 'CANCELLED',
          customer: { userId: BigInt(501), user: {} },
          package: { name: 'Gói Kit', code: 'KIT_9', monthlyPrice: 0, depositFee: 250000, buttonQuantity: 1 },
        },
      }),
    };
    const mockSvcForCtrl: any = {
      createRentalContract: async (cid: any, dto: any) => ({ rentalId: '101', customerId: String(cid), packageId: dto.packageId, status: 'PENDING_PAYMENT' }),
      createRentalPaymentRequest: async (rid: any) => ({ rentalId: String(rid), paymentTransactionId: '55', checkoutUrl: 'https://pay.payos.vn/web/pl_test' }),
    };
    const ctrl = new RentalsController(mockSvcForCtrl);
    const createdOrder = await ctrl.createRentalOrder({ user: { customerProfileId: '77' } }, { packageId: '1' } as any);
    assert.equal(createdOrder.success, true);
    assert.equal(createdOrder.data.rentalId, '101');
    const createdPayReq = await ctrl.createPaymentRequest('101', { user: { userId: '501' } });
    assert.equal(createdPayReq.success, true);

    const realSvc = new RentalsService(
      mockRentalsRepo,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        emitToCustomer: () => {},
        emitToStore: () => {},
        emitToAdmin: (ev: string, payload: any) => adminEmits.push({ ev, payload }),
      } as any,
    );
    const payRes = await realSvc.createRentalPaymentRequest('101', { userId: '501', role: 'CUSTOMER', customerProfileId: '77' });
    assert.equal(payRes.status, 'PENDING');
    await assert.rejects(
      () => realSvc.createRentalPaymentRequest('102', { userId: '501', role: 'CUSTOMER', customerProfileId: '77' }),
      BadRequestException,
    );
    await realSvc.cancelRentalBeforeHandover('102', { userId: '501', role: 'CUSTOMER', customerProfileId: '77' }, 'Đổi ý');
    assert.equal(adminEmits.length, 1);
    assert.equal(adminEmits[0].ev, 'RENTAL_CANCELLED');
    assert.equal(adminEmits[0].payload.refundStatus, 'PENDING_APPROVAL');
    console.log('✓ Remote PayOS rental routes reopened with PENDING_PAYMENT guard & Admin WS cancel emit');
  }

  // 10. StoresService.listActiveStores exposes availableRentalButtonsCount & cache invalidation clears stores:active_page1_20
  {
    const mockPrismaStores: any = {
      store: {
        count: async () => 1,
        findMany: async () => [{
          storeId: BigInt(10),
          name: 'Cửa hàng A',
          code: 'STA',
          email: 'a@test.local',
          phone: '0901112222',
          address: '123 Lê Lợi',
          logoUrl: null,
          latitude: 10.77,
          longitude: 106.7,
          commissionRate: 1.0,
          status: 'ACTIVE',
          createdAt: new Date(),
          _count: { products: 5 },
        }],
      },
      ioTButton: {
        groupBy: async () => [{ custodyStoreId: BigInt(10), _count: { _all: 4 } }],
      },
    };
    const invalidatedKeys: string[] = [];
    const mockCache: any = {
      get: async () => null,
      set: async () => {},
      invalidateKey: async (k: string) => { invalidatedKeys.push(k); },
      invalidatePrefix: async () => {},
    };
    const storesSvc = new StoresService(mockPrismaStores, {} as any, mockCache);
    const listRes = await storesSvc.listActiveStores({ page: 1, pageSize: 20 });
    assert.equal(listRes.items[0].availableRentalButtonsCount, 4);

    await invalidateRentalMutationCaches(mockCache, '50', ['10']);
    assert.ok(invalidatedKeys.includes('stores:active_page1_20'), 'stores:active_page1_20 must be invalidated');
    console.log('✓ StoresService.listActiveStores exposes availableRentalButtonsCount & cache invalidates cleanly');
  }

  // 11. RentalsService.createRentalContract verifies store availableRentalButtonsCount & blocks CASH_STORE from PayOS link
  {
    let availableInStore = 0;
    const mockRepoStock: any = {
      findPackageById: async () => ({ packageId: BigInt(1), packageCode: 'KIT_9', packageName: 'Gói Kit', buttonQuantity: 1, monthlyPrice: 0, depositFee: 250000, isActive: true }),
      findActiveStoreById: async () => ({ storeId: BigInt(10), status: 'ACTIVE' }),
      countAvailableStoreButtonsForRental: async () => availableInStore,
      createRental: async (data: any) => ({
        rentalId: BigInt(888),
        ...data,
        customer: { userId: BigInt(50) },
        package: { packageId: BigInt(1), packageName: 'Gói Kit', buttonQuantity: 1, depositFee: 250000, monthlyPrice: 0 },
      }),
      findRentalById: async () => ({
        rentalId: BigInt(888),
        rentalCode: 'RNT-888',
        customerId: BigInt(77),
        paymentMethod: 'CASH_STORE',
        status: 'PENDING_PAYMENT',
        customer: { userId: BigInt(50) },
      }),
    };
    const rntStockSvc = new RentalsService(mockRepoStock);
    await assert.rejects(
      () => rntStockSvc.createRentalContract('77', { packageId: '1', pickupStoreId: '10', paymentMethod: 'PAYOS' }),
      (err: any) => err instanceof BadRequestException && /0 nút khả dụng/.test(err.message),
    );
    availableInStore = 2;
    const createdOk = await rntStockSvc.createRentalContract('77', { packageId: '1', pickupStoreId: '10', paymentMethod: 'PAYOS' });
    assert.equal(createdOk.rentalId, '888');
    await assert.rejects(
      () => rntStockSvc.createRentalPaymentRequest('888', { userId: '50', role: 'CUSTOMER', customerProfileId: '77' }),
      (err: any) => err instanceof BadRequestException && /CASH_STORE/.test(err.message),
    );
    console.log('✓ createRentalContract enforces pickupStoreId button stock & createRentalPaymentRequest blocks CASH_STORE');
  }

  // 12. StoreCashRepository blocks issuing voucher when BillingCharge already has an active PAYOS payment_link_id
  {
    const prevFlag = process.env.STORE_CASH_COLLECTION_ENABLED;
    process.env.STORE_CASH_COLLECTION_ENABLED = 'true';
    try {
      const mockCashPrisma: any = {
        $transaction: async (fn: any) => fn({
          $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('FROM users')) return [{ user_id: BigInt(50) }];
            if (sql.includes('FROM customer_profile')) return [{ customer_id: BigInt(77) }];
            if (sql.includes('FROM store ')) return [{ store_id: BigInt(10) }];
            if (sql.includes('FROM billing_charges')) {
              return [{
                charge_id: BigInt(90),
                target_id: BigInt(888),
                target_type: 'RENTAL',
                purpose: 'RENTAL_INITIAL',
                currency: 'VND',
                status: 'PENDING',
                payment_method: 'PAYOS',
                payment_link_id: 'pl_active_123',
                checkout_url: 'https://pay.payos.vn/web/pl_active_123',
              }];
            }
            return [];
          },
        }),
      };
      const cashRepo = new StoreCashRepository(mockCashPrisma);
      await assert.rejects(
        () => cashRepo.issueVoucher(BigInt(50), BigInt(888), BigInt(90), BigInt(10)),
        (err: any) => err?.getResponse?.()?.errorCode === 'CHARGE_HAS_ACTIVE_PAYOS_LINK',
      );
      console.log('✓ StoreCashRepository blocks cash voucher when active PAYOS payment link exists');
    } finally {
      if (prevFlag === undefined) delete process.env.STORE_CASH_COLLECTION_ENABLED;
      else process.env.STORE_CASH_COLLECTION_ENABLED = prevFlag;
    }
  }

  // 13. PENDING_HANDOVER reservations reduce available store rental button count & PAYOS rejects < 1000đ deposit
  {
    const mockRepoReserve = new RentalsRepository({
      ioTButton: { count: async () => 2 },
      buttonRental: { aggregate: async () => ({ _sum: { buttonQuantity: 1 } }) },
    } as any);
    assert.equal(await mockRepoReserve.countAvailableStoreButtonsForRental(BigInt(10)), 1);

    const mockPrismaReservedStores: any = {
      store: {
        count: async () => 1,
        findMany: async () => [{
          storeId: BigInt(10), name: 'Cửa hàng B', code: 'STB',
          email: 'b@test.local', phone: '0901112223', address: '456 Nguyễn Huệ',
          logoUrl: null, latitude: 10.77, longitude: 106.7, commissionRate: 1.0,
          status: 'ACTIVE', createdAt: new Date(), _count: { products: 2 },
        }],
      },
      ioTButton: { groupBy: async () => [{ custodyStoreId: BigInt(10), _count: { _all: 1 } }] },
      buttonRental: { groupBy: async () => [{ fulfillmentStoreId: BigInt(10), _sum: { buttonQuantity: 1 } }] },
    };
    const reservedStoresSvc = new StoresService(mockPrismaReservedStores, {} as any);
    const storesList = await reservedStoresSvc.listActiveStores({ page: 1, pageSize: 20 });
    assert.equal(storesList.items[0].availableRentalButtonsCount, 0);

    const rntZeroDepSvc = new RentalsService({
      listAvailablePackages: async () => [],
      findPackageById: async () => ({ packageId: BigInt(44), packageCode: 'GGFGB', packageName: 'vffdv', buttonQuantity: 1, monthlyPrice: 0, depositFee: 0, isActive: true }),
    } as any);
    await assert.rejects(
      () => rntZeroDepSvc.createRentalContract('77', { packageId: '44', paymentMethod: 'PAYOS' }),
      (err: any) => err instanceof BadRequestException && /1\.000đ/.test(err.message),
    );
    console.log('✓ PENDING_HANDOVER reservations deducted from stock & <1000đ PAYOS package rejected cleanly');
  }

  console.log('All rental-two-step-return-and-inspection tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
