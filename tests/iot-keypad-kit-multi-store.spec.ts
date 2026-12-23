import 'reflect-metadata';
import assert from 'node:assert/strict';
import { BadRequestException, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IotEventDto, IotEventType, parseKeypadActionString } from '../src/iot/dto/iot-event.dto';
import { UpdateIotConfigDto } from '../src/iot/dto/update-iot-config.dto';
import { UpdateDeviceKeymapDto } from '../src/devices/dto/devices.dto';
import { HmacAuthGuard } from '../src/common/guards/hmac-auth.guard';
import { CryptoService } from '../src/security/crypto.service';
import { IotController } from '../src/iot/iot.controller';
import { IotService } from '../src/iot/iot.service';
import { OrdersService } from '../src/orders/orders.service';
import { ProvisioningController } from '../src/devices/provisioning.controller';
import { RentalsRepository } from '../src/rentals/rentals.repository';
import { DevicesService } from '../src/devices/devices.service';
import { DeviceTemplatesService } from '../src/devices/device-templates.service';
import { WarrantyRepository } from '../src/warranty/warranty.repository';

async function runTests() {
  console.log('Running iot-keypad-kit-multi-store.spec.ts...');
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });

  // 1. IotEventDto validates KEYPAD_ORDER & 0-quantity CANCEL / FACTORY_RESET
  {
    const keypadPayload = await pipe.transform(
      {
        eventType: 'KEYPAD_ORDER',
        requestId: 'REQ-1001',
        battery: 88,
        rssi: -52,
        storeId: '384',
        productId: 901,
        quantity: 3,
        keyCode: '4',
      },
      { type: 'body', metatype: IotEventDto },
    );
    assert.equal(keypadPayload.eventType, IotEventType.KEYPAD_ORDER);
    assert.equal(keypadPayload.quantity, 3);
    assert.equal(keypadPayload.keyCode, '4');

    const cancelPayload = await pipe.transform(
      { eventType: 'CANCEL', requestId: 'REQ-1002', quantity: 0 },
      { type: 'body', metatype: IotEventDto },
    );
    assert.equal(cancelPayload.quantity, 0);

    await assert.rejects(() =>
      pipe.transform(
        { eventType: 'KEYPAD_ORDER', requestId: 'REQ-1003', keyCode: '0', quantity: 1 },
        { type: 'body', metatype: IotEventDto },
      ),
    );
    await assert.rejects(() =>
      pipe.transform(
        { eventType: 'KEYPAD_ORDER', requestId: 'REQ-1004', keyCode: '2', quantity: 100 },
        { type: 'body', metatype: IotEventDto },
      ),
    );
    console.log('✓ IotEventDto validates KEYPAD_ORDER fields & strict quantity/keyCode bounds');
  }

  // 2. UpdateDeviceKeymapDto validates multi-key configuration
  {
    const parsed = await pipe.transform(
      {
        activeStoreId: '384',
        keymap: [
          { keyCode: '1', storeId: '384', productId: '101', quantity: 2, label: 'Nuoc 20L', enabled: true },
          { keyCode: '2', storeId: '385', productId: '205', quantity: 1, label: 'Gas 12kg', enabled: true },
        ],
      },
      { type: 'body', metatype: UpdateDeviceKeymapDto },
    );
    assert.equal(parsed.keymap.length, 2);
    console.log('✓ UpdateDeviceKeymapDto validates multi-store 1..9 keymap payload');
  }

  // 3. ProvisioningController exposes /iot/bootstrap alias alongside /devices/bootstrap
  {
    const paths = Reflect.getMetadata(PATH_METADATA, ProvisioningController.prototype.bootstrap);
    assert.ok(Array.isArray(paths));
    assert.equal(paths.includes('devices/bootstrap'), true);
    assert.equal(paths.includes('iot/bootstrap'), true);
    console.log('✓ ProvisioningController exposes both /devices/bootstrap & /iot/bootstrap');
  }

  // 4. IotService.getConfig returns stores within 5km, live stock flags & keymap[]
  {
    const mockPrisma: any = {
      ioTButton: {
        findUnique: async () => ({
          buttonId: 410n,
          deviceId: 'SOB-000068',
          buttonCode: 'BTN-145379',
          buttonName: 'Kit Nha B',
          status: 'ACTIVE',
          storeId: 384n,
          activeStoreId: 385n,
          cancelWindowSeconds: 120,
          store: { storeId: 384n, code: 'ST384', name: 'Tap Hoa A', latitude: 10.8501, longitude: 106.7719 },
          activeStore: { storeId: 385n, code: 'ST385', name: 'Gas Gia Dinh' },
          address: { addressId: 1n, latitude: 10.8501, longitude: 106.7719 }, // ref point
          customer: { user: { fullName: 'Tan Tai' }, addresses: [] },
          buttonProducts: [],
          buttonKeymaps: [
            {
              keymapId: 1n,
              keyCode: '1',
              storeId: 384n,
              productId: 11n,
              quantity: 2,
              label: 'Nuoc 20L',
              enabled: true,
              store: { storeId: 384n, status: 'ACTIVE' },
              product: { productId: 11n, productName: 'Nuoc 20L', status: 'ACTIVE', basePrice: 25000, inventory: { quantityOnHand: 10, reservedQuantity: 2 } },
            },
            {
              keymapId: 2n,
              keyCode: '2',
              storeId: 385n,
              productId: 22n,
              quantity: 1,
              label: 'Binh Gas',
              enabled: true,
              store: { storeId: 385n, status: 'ACTIVE' },
              product: { productId: 22n, productName: 'Binh Gas', status: 'ACTIVE', basePrice: 350000, inventory: { quantityOnHand: 3, reservedQuantity: 3 } },
            },
          ],
        }),
      },
      store: {
        findMany: async () => [
          {
            storeId: 384n,
            code: 'ST384',
            name: 'Tap Hoa A',
            status: 'ACTIVE',
            latitude: 10.8501,
            longitude: 106.7719, // 0m
            products: [
              { productId: 11n, productCode: 'P11', productName: 'Nuoc 20L', status: 'ACTIVE', basePrice: 25000, inventory: { quantityOnHand: 10, reservedQuantity: 2 } },
            ],
          },
          {
            storeId: 385n,
            code: 'ST385',
            name: 'Gas Gia Dinh',
            status: 'ACTIVE',
            latitude: 10.865,
            longitude: 106.78, // ~1.9km (< 5km)
            products: [
              { productId: 22n, productCode: 'P22', productName: 'Binh Gas', status: 'ACTIVE', basePrice: 350000, inventory: { quantityOnHand: 3, reservedQuantity: 3 } },
            ],
          },
          {
            storeId: 399n,
            code: 'ST399',
            name: 'Cua Hang Xa (>5km)',
            status: 'ACTIVE',
            latitude: 10.95,
            longitude: 106.90, // >17km (excluded!)
            products: [
              { productId: 99n, productCode: 'P99', productName: 'Mi Tom', status: 'ACTIVE', basePrice: 10000, inventory: { quantityOnHand: 50, reservedQuantity: 0 } },
            ],
          },
        ],
      },
    };

    const iotSvc = new IotService(mockPrisma, {} as any);
    const cfg = await iotSvc.getConfig({ buttonId: 410n });
    assert.equal(cfg.success, true);
    assert.equal(cfg.data.activeStoreId, '385');
    assert.equal(cfg.data.cancelWindowSeconds, 120);
    assert.equal(cfg.data.stores.length, 2, 'Store >5km must be excluded from GET /iot/config');
    assert.equal(cfg.data.stores[0].storeId, '384');
    assert.equal(cfg.data.stores[0].products[0].inStock, true);
    assert.equal(cfg.data.stores[0].products[0].isAvailable, true);
    assert.equal(cfg.data.stores[0].products[0].stockQuantity, 8);
    assert.equal(cfg.data.stores[1].storeId, '385');
    assert.equal(cfg.data.stores[1].products[0].inStock, false);
    assert.equal(cfg.data.stores[1].products[0].stockQuantity, 0);
    assert.equal(cfg.data.keymap.length, 2);
    assert.equal(cfg.data.keymap[0].enabled, true);
    assert.equal(cfg.data.keymap[1].enabled, false, 'Out-of-stock keymap slot must report enabled=false');
    console.log('✓ IotService.getConfig returns <=5km stores, stock flags, activeStoreId & keymap[]');
  }

  // 5. IotService.handleEvent enforces 120s CANCEL window, KEYPAD_ORDER qty >= 1, and clears keymaps on FACTORY_RESET
  {
    let cancelledOrderId: bigint | null = null;
    let deletedKeymapButtonId: bigint | null = null;
    let updatedButtonData: any = null;
    const orderCreatedAt = new Date(Date.now() - 90_000); // 90s ago: within 120s window!

    const mockPrisma: any = {
      order: {
        findFirst: async () => ({ orderId: 777n, createdAt: orderCreatedAt, orderStatus: 'PENDING' }),
      },
      $transaction: async (cb: any) =>
        cb({
          buttonProduct: { deleteMany: async () => ({ count: 1 }) },
          buttonKeymap: {
            deleteMany: async ({ where }: any) => {
              deletedKeymapButtonId = where.buttonId;
              return { count: 2 };
            },
          },
          ioTButton: {
            update: async ({ data }: any) => {
              updatedButtonData = data;
              return data;
            },
          },
        }),
      $queryRawUnsafe: async () => [{ id: 1n, status: 'PROCESSING', lease_token: 'tok', order_id: null }],
      $executeRawUnsafe: async () => 1,
      customerProfile: { findUnique: async () => null },
    };

    const mockOrdersService: any = {
      cancelOrder: async (orderId: bigint) => {
        cancelledOrderId = orderId;
        return { orderId: orderId.toString(), orderStatus: 'CANCELLED' };
      },
      handleButtonEvent: async () => {
        throw new Error('Should not create order when qty=0');
      },
    };

    const iotSvc = new IotService(mockPrisma, mockOrdersService);
    const cancelRes = await iotSvc.handleEvent(
      { buttonId: 410n, deviceId: 'SOB-000068' },
      { eventType: 'CANCEL', requestId: 'REQ-CANCEL-90S', quantity: 0 },
    );
    assert.equal(cancelRes.code, 'ORDER_CANCELLED');
    assert.equal(cancelledOrderId, 777n);

    iotSvc.deviceCooldowns.clear();
    await assert.rejects(
      () =>
        iotSvc.handleEvent(
          { buttonId: 410n, deviceId: 'SOB-000068' },
          { eventType: 'KEYPAD_ORDER', requestId: 'REQ-QTY-ZERO', storeId: '384', productId: '11', quantity: 0, keyCode: '1' },
        ),
      (err: any) => err instanceof BadRequestException,
    );

    iotSvc.deviceCooldowns.clear();
    const resetRes = await iotSvc.handleEvent(
      { buttonId: 410n, deviceId: 'SOB-000068', custodyStoreId: 384n, customerId: 228n },
      { eventType: 'FACTORY_RESET', requestId: 'REQ-RESET-1', quantity: 0 },
    );
    assert.equal(resetRes.code, 'DEVICE_FACTORY_RESET_OK');
    assert.equal(deletedKeymapButtonId, 410n);
    assert.equal(updatedButtonData.activeStoreId, null);
    assert.equal('rentalId' in updatedButtonData, false, 'Physical FACTORY_RESET must NOT wipe rentalId');
    console.log('✓ 120s CANCEL window, KEYPAD_ORDER qty guard & FACTORY_RESET keymap cleanup verified');
  }

  // 6. OrdersService.handleButtonEvent resolves target store/product & syncs activeStoreId + button_keymaps
  {
    let capturedFallbackButton: any = null;
    let invalidations: string[] = [];
    const mockRepo: any = {
      findButtonByIdentifier: async () => ({
        buttonId: 410n,
        deviceId: 'SOB-000068',
        buttonCode: 'BTN-145379',
        storeId: 384n,
        activeStoreId: 384n,
        customerId: 228n,
        status: 'ACTIVE',
        inventoryState: 'IN_CUSTOMER_CUSTODY',
        canOrder: true,
        store: { storeId: 384n, name: 'Store A', status: 'ACTIVE', ownerUserId: 10n },
        customer: { userId: 50n, user: { fullName: 'Tan Tai' }, addresses: [] },
        buttonProducts: [],
        buttonKeymaps: [],
      }),
      findStoreBasicById: async (storeId: bigint) =>
        storeId === 385n ? { storeId: 385n, name: 'Store B', status: 'ACTIVE', ownerUserId: 20n } : null,
      findActiveProductInStore: async (productId: bigint, storeId: bigint) =>
        storeId === 385n && productId === 555n
          ? { productId: 555n, storeId: 385n, productName: 'Binh Gas 12kg', status: 'ACTIVE', basePrice: 320000 }
          : null,
      findOrderByButtonAndRequestId: async () => null,
      assertCustomerNotBlockedByStore: async () => {},
      checkStoreEligibleForOrders: async () => ({ eligible: true, storeName: 'Store B', ownerUserId: 20n }),
      createOrderFallbackTx: async (effButton: any) => {
        capturedFallbackButton = effButton;
        return 9001n;
      },
      findOrderById: async (orderId: bigint) => ({
        orderId,
        orderCode: 'ORD-TEST-9001',
        storeId: 385n,
        customerId: 228n,
        orderStatus: 'PENDING',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 960000,
        items: [],
      }),
    };
    const mockCache: any = {
      invalidatePrefix: async (p: string) => {
        invalidations.push(p);
      },
      invalidateKey: async () => {},
    };

    const ordersSvc = new OrdersService(mockRepo, undefined, undefined, undefined, undefined, mockCache);
    // Reject cross-store product mismatch (Store B + Product not belonging to Store B)
    await assert.rejects(
      () =>
        ordersSvc.handleButtonEvent(
          { deviceId: 'SOB-000068' },
          { eventType: 'KEYPAD_ORDER', requestId: 'REQ-XSTORE-BAD', storeId: '385', productId: '999', quantity: 2, keyCode: '3' },
        ),
      (err: any) => err instanceof BadRequestException,
    );

    const okRes = await ordersSvc.handleButtonEvent(
      { deviceId: 'SOB-000068' },
      { eventType: 'KEYPAD_ORDER', requestId: 'REQ-XSTORE-OK', storeId: '385', productId: '555', quantity: 3, keyCode: '3' },
    );
    assert.equal(okRes.order.orderCode, 'ORD-TEST-9001');
    assert.equal(capturedFallbackButton.storeId, 385n);
    assert.equal(capturedFallbackButton.buttonProducts[0].productId, 555n);
    assert.equal(capturedFallbackButton.buttonProducts[0].quantity, 3);
    assert.equal(capturedFallbackButton._keypadSync.storeId, 385n);
    assert.equal(capturedFallbackButton._keypadSync.keyCode, '3');
    assert.equal(capturedFallbackButton._keypadSync.quantity, 3);
    assert.equal(invalidations.includes('dash:store:385:'), true);
    console.log('✓ OrdersService.handleButtonEvent handles multi-store KEYPAD_ORDER & blocks cross-store spoofing');
  }

  // 7. RentalsRepository.restoreReturnedButtonToWarehouseTx clears activeStoreId and buttonKeymap rows
  {
    let keymapDeleted = false;
    let updatedBtnData: any = null;
    const rentalsRepo = new RentalsRepository({} as any);
    await (rentalsRepo as any).restoreReturnedButtonToWarehouseTx(
      {
        ioTButton: {
          update: async ({ data }: any) => {
            updatedBtnData = data;
            return data;
          },
        },
        buttonProduct: { deleteMany: async () => ({ count: 0 }) },
        buttonKeymap: {
          deleteMany: async ({ where }: any) => {
            assert.equal(where.buttonId, 410n);
            keymapDeleted = true;
            return { count: 9 };
          },
        },
        deviceMovement: { create: async () => ({}) },
      },
      { buttonId: 410n, rentalId: 75n, receiptStoreId: 384n, staffUserId: 9n, isPlatformOperator: true },
    );
    assert.equal(keymapDeleted, true);
    assert.equal(updatedBtnData.activeStoreId, null);
    assert.equal(updatedBtnData.inventoryState, 'IN_PLATFORM_WAREHOUSE');
    assert.equal(updatedBtnData.status, 'UNASSIGNED');
    console.log('✓ RentalsRepository.restoreReturnedButtonToWarehouseTx wipes activeStoreId & buttonKeymaps cleanly');
  }

  // 8. DevicesService.updateKeymap maps keys across multiple stores and formats button keymaps
  {
    let persistedParams: any = null;
    const mockRepo: any = {
      findByIdentifier: async () => ({
        buttonId: 410n,
        deviceId: 'SOB-000068',
        buttonCode: 'BTN-145379',
        storeId: 384n,
        activeStoreId: 385n,
        customerId: 228n,
        status: 'ACTIVE',
        buttonProducts: [],
        buttonKeymaps: [
          { keymapId: 1n, keyCode: '1', storeId: 385n, productId: 555n, quantity: 2, label: 'Binh Gas 12kg', enabled: true, store: { name: 'Store B' }, product: { productName: 'Binh Gas 12kg' } },
        ],
      }),
      findActiveStoreById: async (sId: bigint) => ({ storeId: sId, name: `Store ${sId}`, status: 'ACTIVE' }),
      findActiveProductInStore: async (pId: bigint, sId: bigint) => ({ productId: pId, storeId: sId, productName: `Prod ${pId}`, status: 'ACTIVE' }),
      upsertButtonKeymapsTx: async (_bId: bigint, params: any) => {
        persistedParams = params;
      },
    };
    const devSvc = new DevicesService(mockRepo, {} as any);
    const updatedBtn = await devSvc.updateKeymap(
      'SOB-000068',
      {
        activeStoreId: '385',
        keymap: [{ keyCode: '1', storeId: '385', productId: '555', quantity: 2 }],
      },
      { role: 'CUSTOMER', customerProfileId: '228', userId: '50' },
    );
    assert.equal(persistedParams.activeStoreId, 385n);
    assert.equal(persistedParams.slots[0].storeId, 385n);
    assert.equal(updatedBtn?.keymaps?.length, 1);
    assert.equal(updatedBtn?.activeStoreId, '385');
    console.log('✓ DevicesService.updateKeymap validates multi-store slots & formats keymaps');
  }

  // 9. SINGLE_PRESS / simulate-press fallback uses enabled keymap when legacy buttonProducts is empty
  {
    let capturedButton: any = null;
    const mockRepo: any = {
      findButtonByIdentifier: async () => ({
        buttonId: 410n,
        deviceId: 'SOB-000068',
        buttonCode: 'BTN-145379',
        storeId: 384n,
        activeStoreId: 385n,
        customerId: 228n,
        status: 'ACTIVE',
        inventoryState: 'IN_CUSTOMER_CUSTODY',
        canOrder: true,
        store: { storeId: 384n, name: 'Store A', status: 'ACTIVE', ownerUserId: 10n },
        customer: { userId: 50n, user: { fullName: 'Tan Tai' }, addresses: [] },
        buttonProducts: [],
        buttonKeymaps: [
          {
            keymapId: 10n,
            keyCode: '1',
            storeId: 385n,
            productId: 555n,
            quantity: 2,
            enabled: true,
            store: { storeId: 385n, name: 'Store B', status: 'ACTIVE', ownerUserId: 20n },
            product: { productId: 555n, storeId: 385n, productName: 'Binh Gas 12kg', status: 'ACTIVE', basePrice: 320000 },
          },
        ],
      }),
      findOrderByButtonAndRequestId: async () => null,
      assertCustomerNotBlockedByStore: async () => {},
      checkStoreEligibleForOrders: async () => ({ eligible: true, storeName: 'Store B', ownerUserId: 20n }),
      createOrderFallbackTx: async (effButton: any) => {
        capturedButton = effButton;
        return 9002n;
      },
      findOrderById: async (orderId: bigint) => ({
        orderId,
        orderCode: 'ORD-SIM-9002',
        storeId: 385n,
        customerId: 228n,
        orderStatus: 'PENDING',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 640000,
        items: [],
      }),
    };
    const ordersSvc = new OrdersService(mockRepo, undefined, {
      emitToStore: () => { },
      emitToCustomer: () => { },
      emitToDriver: () => { },
    } as any);
    const res = await ordersSvc.handleButtonEvent(
      { deviceId: 'SOB-000068' },
      { eventType: 'SINGLE_PRESS', requestId: 'REQ-SIM-KEYMAP-1' },
    );
    assert.equal(res.order.orderCode, 'ORD-SIM-9002');
    assert.equal(capturedButton.storeId, 385n);
    assert.equal(capturedButton.buttonProducts[0].productId, 555n);
    assert.equal(capturedButton.buttonProducts[0].quantity, 2);
    console.log('✓ SINGLE_PRESS / simulate-press falls back cleanly to enabled keymap slot');
  }

  // 10. Warranty 1-1 swap transfers activeStoreId & buttonKeymaps from broken Kit A to replacement Kit B
  {
    let transferredKeymaps = false;
    let newBtnActiveStoreId: any = null;
    const warrantyRepo = new WarrantyRepository({
      $transaction: async (cb: any) =>
        cb({
          $queryRaw: async () => [],
          $queryRawUnsafe: async (sql: string) => {
            if (sql.includes('FROM warranty_tickets')) {
              return [
                {
                  ticket_id: 77n,
                  ticket_code: 'WRT-KIT-1',
                  button_id: 410n,
                  replacement_button_id: 411n,
                  store_id: 384n,
                  customer_id: 228n,
                  rental_id: 75n,
                  status: 'PENDING',
                  fault_group: 'GROUP_A',
                  fault_code: 'HARDWARE_DEFECT',
                },
              ];
            }
            if (sql.includes('WHERE button_id = $1 FOR UPDATE')) {
              return [
                {
                  button_id: 410n,
                  device_id: 'SOB-000068',
                  store_id: 384n,
                  custody_store_id: null,
                  customer_id: 228n,
                  rental_id: 75n,
                  address_id: 1n,
                  active_store_id: 385n,
                  status: 'ACTIVE',
                  inventory_state: 'IN_CUSTOMER_CUSTODY',
                  can_order: true,
                },
              ];
            }
            return [];
          },
          warrantyTicket: {
            findUnique: async () => ({
              ticketId: 77n,
              ticketCode: 'WRT-KIT-1',
              buttonId: 410n,
              replacementButtonId: 411n,
              storeId: 384n,
              customerId: 228n,
              rentalId: 75n,
              status: 'PENDING',
              faultGroup: 'GROUP_A',
              faultCode: 'HARDWARE_DEFECT',
            }),
            findFirst: async () => null,
            update: async () => ({ ticketId: 77n, status: 'SWAPPED' }),
          },
          rentalReturn: { findFirst: async () => null },
          ioTButton: {
            findUnique: async ({ where }: any) => {
              if (where.buttonId === 410n) {
                return {
                  buttonId: 410n,
                  deviceId: 'SOB-000068',
                  storeId: 384n,
                  custodyStoreId: null,
                  customerId: 228n,
                  rentalId: 75n,
                  addressId: 1n,
                  activeStoreId: 385n,
                  status: 'ACTIVE',
                  inventoryState: 'IN_CUSTOMER_CUSTODY',
                  canOrder: true,
                };
              }
              return {
                buttonId: 411n,
                deviceId: 'SOB-000069',
                storeId: 384n,
                custodyStoreId: 384n,
                customerId: null,
                rentalId: null,
                status: 'INACTIVE',
                inventoryState: 'ALLOCATED_TO_STORE',
              };
            },
            update: async ({ where, data }: any) => {
              if (where.buttonId === 411n) newBtnActiveStoreId = data.activeStoreId;
              return data;
            },
          },
          buttonRental: { findUnique: async () => ({ rentalId: 75n, customerId: 228n, status: 'ACTIVE' }) },
          buttonProduct: { deleteMany: async () => ({}), updateMany: async () => ({}) },
          buttonKeymap: {
            deleteMany: async () => ({}),
            updateMany: async ({ where, data }: any) => {
              if (where.buttonId === 410n && data.buttonId === 411n) transferredKeymaps = true;
              return { count: 9 };
            },
          },
          deviceMovement: { create: async () => ({}) },
          rentalAuditLog: { create: async () => ({}) },
        }),
    } as any);

    await warrantyRepo.approveSwapAtomicTx(77n, 411n, 9n, 'Swap Kit A -> B');
    assert.equal(newBtnActiveStoreId, 385n);
    assert.equal(transferredKeymaps, true);
    console.log('✓ Warranty 1-1 swap transfers activeStoreId & buttonKeymaps to replacement Kit');
  }

  // 11. parseKeypadActionString & IotService.handleEvent parse hybrid action "KEY_<k>_QTY_<q>"
  {
    assert.deepEqual(parseKeypadActionString('KEY_3_QTY_5'), { keyCode: '3', quantity: 5 });
    assert.deepEqual(parseKeypadActionString('key_9'), { keyCode: '9', quantity: undefined });
    assert.deepEqual(parseKeypadActionString('KEY_3_QTY_0'), { keyCode: '3', quantity: 0 });
    assert.equal(parseKeypadActionString('SINGLE_PRESS'), null);

    let capturedOrderPayload: any = null;
    const mockPrisma: any = {
      $queryRawUnsafe: async () => [{ id: 1n }],
      $executeRawUnsafe: async () => 1,
    };
    const mockOrdersService: any = {
      eventsGateway: { emitToStore: () => {}, emitToCustomer: () => {} },
      handleButtonEvent: async (_dev: any, payload: any) => {
        capturedOrderPayload = payload;
        return { order: { orderId: '9101', orderCode: 'ORD-ACT-9101' } };
      },
    };
    const iotSvc = new IotService(mockPrisma, mockOrdersService);
    iotSvc.deviceCooldowns.clear();

    const actRes = await iotSvc.handleEvent(
      { buttonId: 410n, deviceId: 'SOB-000068', storeId: 384n, customerId: 228n },
      { requestId: 'REQ-ACT-1', eventType: 'SINGLE_PRESS', action: 'KEY_3_QTY_5', battery: 88, rssi: -55 },
    );
    assert.equal(actRes.success, true);
    assert.equal(capturedOrderPayload.eventType, 'KEYPAD_ORDER');
    assert.equal(capturedOrderPayload.keyCode, '3');
    assert.equal(capturedOrderPayload.quantity, 5);

    await assert.rejects(
      () =>
        iotSvc.handleEvent(
          { buttonId: 410n, deviceId: 'SOB-000068', storeId: 384n, customerId: 228n },
          { requestId: 'REQ-ACT-BAD-QTY', eventType: 'SINGLE_PRESS', action: 'KEY_3_QTY_0' },
        ),
      (err: any) => err instanceof BadRequestException,
    );
    console.log('✓ IotService.handleEvent parses hybrid action KEY_<k>_QTY_<q> into KEYPAD_ORDER & validates qty');
  }

  // 12. OrdersService.handleButtonEvent resolves keymap slot & qty override when receiving "action": "KEY_<k>_QTY_<q>"
  {
    let capturedEffButton: any = null;
    const mockRepo: any = {
      findButtonByIdentifier: async () => ({
        buttonId: 410n,
        deviceId: 'SOB-000068',
        buttonCode: 'BTN-145379',
        storeId: 384n,
        activeStoreId: 384n,
        customerId: 228n,
        status: 'ACTIVE',
        inventoryState: 'IN_CUSTOMER_CUSTODY',
        canOrder: true,
        store: { storeId: 384n, name: 'Store A', status: 'ACTIVE', ownerUserId: 10n },
        customer: { userId: 50n, user: { fullName: 'Tan Tai' }, addresses: [] },
        buttonProducts: [
          { productId: 111n, quantity: 1, product: { productId: 111n, productName: 'Mon 1', status: 'ACTIVE', basePrice: 20000 } },
        ],
        buttonKeymaps: [
          { keyCode: '1', storeId: 384n, productId: 111n, quantity: 1, enabled: true, product: { productId: 111n, productName: 'Mon 1', status: 'ACTIVE', basePrice: 20000 } },
          { keyCode: '3', storeId: 385n, productId: 555n, quantity: 2, enabled: true, store: { storeId: 385n, name: 'Store B', status: 'ACTIVE', ownerUserId: 20n }, product: { productId: 555n, productName: 'Binh Gas 12kg', status: 'ACTIVE', basePrice: 320000 } },
        ],
      }),
      findOrderByButtonAndRequestId: async () => null,
      assertCustomerNotBlockedByStore: async () => {},
      checkStoreEligibleForOrders: async () => ({ eligible: true, storeName: 'Store B', ownerUserId: 20n }),
      createOrderFallbackTx: async (effButton: any) => {
        capturedEffButton = effButton;
        return 9102n;
      },
      findOrderById: async (orderId: bigint) => ({
        orderId,
        orderCode: 'ORD-ACT-9102',
        storeId: 385n,
        customerId: 228n,
        orderStatus: 'PENDING',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 1600000,
        items: [],
      }),
    };

    const ordersSvc = new OrdersService(mockRepo, undefined, {
      emitToStore: () => { },
      emitToCustomer: () => { },
      emitToDriver: () => { },
    } as any);
    const res = await ordersSvc.handleButtonEvent(
      { deviceId: 'SOB-000068' },
      { eventType: 'SINGLE_PRESS', action: 'KEY_3_QTY_5', requestId: 'REQ-ORDERS-ACT-1' },
    );
    assert.equal(res.order.orderCode, 'ORD-ACT-9102');
    assert.equal(capturedEffButton.storeId, 385n);
    assert.equal(capturedEffButton.buttonProducts[0].productId, 555n);
    assert.equal(capturedEffButton.buttonProducts[0].quantity, 5);
    assert.equal(capturedEffButton._keypadSync.keyCode, '3');
    assert.equal(capturedEffButton._keypadSync.quantity, 5);
    console.log('✓ OrdersService.handleButtonEvent picks slot 3 & quantity 5 from action="KEY_3_QTY_5"');
  }

  // 13. HmacAuthGuard accepts GET signed with "" AND legacy "{}", rejects tampered/empty sig on POST
  {
    const cryptoSvc = new CryptoService();
    const secret = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const mockDevicesRepo: any = {
      findByDeviceId: async () => ({ buttonId: 410n, deviceId: 'SOB-000068', status: 'ACTIVE', hmacSecret: secret }),
      consumeDeviceNonce: async () => true,
    };
    const guard = new HmacAuthGuard(mockDevicesRepo, cryptoSvc);
    const ts = String(Date.now());

    const makeCtx = (method: string, body: any, sig: string, nonce: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            method,
            body,
            headers: {
              'x-device-id': 'SOB-000068',
              'x-timestamp': ts,
              'x-nonce': nonce,
              'x-signature': sig,
            },
          }),
        }),
      }) as any;

    const getEmptySig = cryptoSvc.calculateDeviceSignature(secret, 'SOB-000068', ts, 'nonce-get-1', '');
    assert.equal(await guard.canActivate(makeCtx('GET', undefined, getEmptySig, 'nonce-get-1')), true);

    const getLegacyBracesSig = cryptoSvc.calculateDeviceSignature(secret, 'SOB-000068', ts, 'nonce-get-2', '{}');
    assert.equal(await guard.canActivate(makeCtx('GET', {}, getLegacyBracesSig, 'nonce-get-2')), true);

    await assert.rejects(
      () => guard.canActivate(makeCtx('GET', undefined, 'deadbeef'.repeat(8), 'nonce-get-bad')),
      (err: any) => err instanceof UnauthorizedException,
    );

    // Non-empty POST must match JSON.stringify(body) strictly ("" or "{}" must fail)
    const postWrongEmptySig = cryptoSvc.calculateDeviceSignature(secret, 'SOB-000068', ts, 'nonce-post-bad', '');
    await assert.rejects(
      () => guard.canActivate(makeCtx('POST', { requestId: 'R1' }, postWrongEmptySig, 'nonce-post-bad')),
      (err: any) => err instanceof UnauthorizedException,
    );
    const postValidSig = cryptoSvc.calculateDeviceSignature(
      secret,
      'SOB-000068',
      ts,
      'nonce-post-ok',
      JSON.stringify({ requestId: 'R1' }),
    );
    assert.equal(await guard.canActivate(makeCtx('POST', { requestId: 'R1' }, postValidSig, 'nonce-post-ok')), true);
    console.log('✓ HmacAuthGuard verifies GET with "" or "{}" and keeps strict JSON verification on POST');
  }

  // 14. IotService.getConfig includes keymap[].storeName and caps hardware payload at max 9 stores x 9 products
  {
    const twelveStores = Array.from({ length: 12 }, (_, idx) => {
      const sId = BigInt(500 + idx);
      return {
        storeId: sId,
        code: `ST${500 + idx}`,
        name: `Cua Hang ${idx + 1}`,
        status: 'ACTIVE',
        latitude: 10.8501 + idx * 0.0005,
        longitude: 106.7719,
        products: Array.from({ length: 14 }, (_, pIdx) => ({
          productId: BigInt(1000 + idx * 20 + pIdx),
          productCode: `P${pIdx + 1}`,
          productName: `Mon ${pIdx + 1}`,
          status: 'ACTIVE',
          basePrice: 20000,
          inventory: { quantityOnHand: 20, reservedQuantity: 0 },
        })),
      };
    });

    const mockPrisma: any = {
      ioTButton: {
        findUnique: async () => ({
          buttonId: 410n,
          deviceId: 'SOB-000068',
          buttonCode: 'BTN-145379',
          buttonName: 'Kit 9 Phim',
          status: 'ACTIVE',
          storeId: 500n,
          activeStoreId: 501n,
          cancelWindowSeconds: 120,
          store: { storeId: 500n, name: 'Cua Hang 1', status: 'ACTIVE', latitude: 10.8501, longitude: 106.7719 },
          activeStore: { storeId: 501n, name: 'Cua Hang 2', status: 'ACTIVE' },
          address: { latitude: 10.8501, longitude: 106.7719 },
          customer: { addresses: [] },
          buttonProducts: [],
          buttonKeymaps: [
            {
              keyCode: '1',
              storeId: 501n,
              productId: 1020n,
              quantity: 2,
              label: 'Mon 1',
              enabled: true,
              store: { storeId: 501n, status: 'ACTIVE' }, // deliberately omit name to verify storeNameById lookup
              product: { productId: 1020n, productName: 'Mon 1', status: 'ACTIVE', basePrice: 20000, inventory: { quantityOnHand: 5, reservedQuantity: 0 } },
            },
          ],
        }),
      },
      store: { findMany: async () => twelveStores },
    };

    const iotSvc = new IotService(mockPrisma, {} as any);
    const cfg = await iotSvc.getConfig({ buttonId: 410n });
    assert.equal(cfg.data.stores.length, 9, 'stores[] must be capped at max 9 for ESP32-S3 RAM');
    assert.equal(cfg.data.stores[0].products.length, 9, 'products[] per store must be capped at max 9');
    assert.equal(cfg.data.keymap[0].storeName, 'Cua Hang 2', 'keymap[] must include resolved storeName');
    console.log('✓ IotService.getConfig enriches keymap[].storeName and enforces 9 stores x 9 products limit');
  }

  // 15. PATCH /api/v1/iot/config & HEARTBEAT activeStoreId sync DB + emit device:configured
  {
    const patchPath = Reflect.getMetadata(PATH_METADATA, IotController.prototype.updateConfig);
    assert.equal(patchPath, 'config');
    const patchDto = await pipe.transform(
      { activeStoreId: '385', keyCode: '3', quantity: 7 },
      { type: 'body', metatype: UpdateIotConfigDto },
    );
    assert.equal(patchDto.activeStoreId, '385');
    assert.equal(patchDto.keyCode, '3');
    assert.equal(patchDto.quantity, 7);

    let savedActiveStoreId: any = 384n;
    let savedSlot3Qty: number = 2;
    const emittedEvents: Array<{ target: string; event: string; payload: any }> = [];
    let cacheInvalidated = false;

    const mockPrisma: any = {
      ioTButton: {
        findUnique: async () => ({
          buttonId: 410n,
          deviceId: 'SOB-000068',
          buttonCode: 'BTN-145379',
          buttonName: 'Kit 9 Phim',
          status: 'ACTIVE',
          storeId: 384n,
          activeStoreId: savedActiveStoreId,
          customerId: 228n,
          cancelWindowSeconds: 120,
          store: { storeId: 384n, name: 'Tap Hoa A', status: 'ACTIVE', latitude: 10.8501, longitude: 106.7719 },
          activeStore: { storeId: savedActiveStoreId, name: savedActiveStoreId === 385n ? 'Gas Gia Dinh' : 'Tap Hoa A', status: 'ACTIVE' },
          address: { latitude: 10.8501, longitude: 106.7719 },
          customer: { addresses: [] },
          buttonProducts: [],
          buttonKeymaps: [
            {
              keyCode: '3',
              storeId: 385n,
              productId: 555n,
              quantity: savedSlot3Qty,
              label: 'Binh Gas 12kg',
              enabled: true,
              store: { storeId: 385n, name: 'Gas Gia Dinh', status: 'ACTIVE' },
              product: { productId: 555n, productName: 'Binh Gas 12kg', status: 'ACTIVE', basePrice: 320000, inventory: { quantityOnHand: 10, reservedQuantity: 0 } },
            },
          ],
        }),
      },
      store: {
        findUnique: async ({ where }: any) =>
          where.storeId === 385n
            ? { storeId: 385n, name: 'Gas Gia Dinh', status: 'ACTIVE', latitude: 10.865, longitude: 106.78, subscriptions: [{ status: 'ACTIVE' }] }
            : null,
        findMany: async () => [
          { storeId: 384n, name: 'Tap Hoa A', status: 'ACTIVE', latitude: 10.8501, longitude: 106.7719, products: [] },
          { storeId: 385n, name: 'Gas Gia Dinh', status: 'ACTIVE', latitude: 10.865, longitude: 106.78, products: [] },
        ],
      },
      product: {
        findFirst: async ({ where }: any) =>
          where.productId === 555n && where.storeId === 385n
            ? { productId: 555n, productName: 'Binh Gas 12kg', status: 'ACTIVE' }
            : null,
      },
      $transaction: async (cb: any) =>
        cb({
          ioTButton: {
            update: async ({ data }: any) => {
              savedActiveStoreId = data.activeStoreId;
              return data;
            },
          },
          buttonKeymap: {
            upsert: async ({ update }: any) => {
              savedSlot3Qty = update.quantity;
              return update;
            },
          },
        }),
    };

    const mockOrdersService: any = {
      eventsGateway: {
        emitDeviceEvent: (storeId: string | null, customerId: string | null, event: string, payload: any) => {
          emittedEvents.push({ target: `device:${storeId}:${customerId}`, event, payload });
        },
        emitToStore: (storeId: string, event: string, payload: any) => {
          emittedEvents.push({ target: `store:${storeId}`, event, payload });
        },
        emitToCustomer: (customerId: string, event: string, payload: any) => {
          emittedEvents.push({ target: `customer:${customerId}`, event, payload });
        },
      },
    };
    const mockCache: any = {
      invalidatePrefix: async () => {
        cacheInvalidated = true;
      },
    };

    const iotSvc = new IotService(mockPrisma, mockOrdersService, mockCache);
    const syncRes = await iotSvc.syncConfigFromDevice(
      { buttonId: 410n, deviceId: 'SOB-000068' },
      { activeStoreId: '385', keyCode: '3', quantity: 7 },
    );
    assert.equal(syncRes.success, true);
    assert.equal(savedActiveStoreId, 385n);
    assert.equal(savedSlot3Qty, 7);
    assert.equal(cacheInvalidated, true);
    assert.equal(syncRes.data.activeStoreId, '385');
    assert.equal(syncRes.data.keymap[0].qty, 7);
    assert.equal(emittedEvents.some((e) => e.event === 'device:configured' && e.payload.activeStoreId === '385'), true);

    emittedEvents.length = 0;
    const hbRes: any = await iotSvc.handleEvent(
      { buttonId: 410n, deviceId: 'SOB-000068', storeId: 384n, customerId: 228n },
      { requestId: 'HB-SYNC-1', eventType: 'HEARTBEAT', activeStoreId: '385', battery: 90, rssi: -48 },
    );
    assert.equal(hbRes.code, 'DEVICE_HEARTBEAT_ACK');
    assert.equal(hbRes.data.activeStoreId, '385');
    assert.equal(emittedEvents.some((e) => e.event === 'device:configured'), true);
    assert.equal(emittedEvents.some((e) => e.event === 'DEVICE_HEARTBEAT'), true);
    console.log('✓ PATCH /iot/config & HEARTBEAT activeStoreId sync DB + emit device:configured');
  }

  // 16. OrdersService.cancelOrder dispatches FCM Push (createAndDispatchNotification) with ORDER_CANCELLED contract
  {
    const wsEvents: Array<{ target: string; event: string; payload: any }> = [];
    const pushNotifications: any[] = [];
    const mockRepo: any = {
      findOrderById: async () => ({
        orderId: 9001n,
        orderCode: 'ORD-20261212-9001',
        storeId: 384n,
        customerId: 228n,
        buttonId: 410n,
        orderStatus: 'PENDING',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 320000,
        createdAt: new Date(),
        button: { cancelWindowSeconds: 120 },
        customer: { userId: 50n },
        store: { ownerUserId: 10n },
        items: [],
      }),
      cancelOrderAtomicTx: async () => ({
        orderId: 9001n,
        orderCode: 'ORD-20261212-9001',
        storeId: 384n,
        customerId: 228n,
        buttonId: 410n,
        orderStatus: 'CANCELLED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 320000,
        items: [],
      }),
    };
    const mockGateway: any = {
      emitToStore: (storeId: string, event: string, payload: any) => wsEvents.push({ target: `store:${storeId}`, event, payload }),
      emitToCustomer: (customerId: string, event: string, payload: any) => wsEvents.push({ target: `customer:${customerId}`, event, payload }),
    };
    const mockNotifications: any = {
      createAndDispatchNotification: async (params: any) => {
        pushNotifications.push(params);
        return params;
      },
    };

    const ordersSvc = new OrdersService(mockRepo, undefined, mockGateway, undefined, mockNotifications);
    await ordersSvc.cancelOrder(9001n, 'Khách bấm nút vật lý để hủy đơn');

    assert.equal(wsEvents.some((e) => e.target === 'customer:228' && e.event === 'ORDER_CANCELLED'), true);
    assert.equal(pushNotifications.length, 1);
    assert.equal(pushNotifications[0].userId, 50n);
    assert.equal(pushNotifications[0].type, 'ORDER_CANCELLED');
    assert.equal(pushNotifications[0].title, 'Đã hủy đơn #9001');
    assert.equal(pushNotifications[0].body, 'Đơn #9001 đã hủy: Khách bấm nút vật lý để hủy đơn');
    assert.deepEqual(pushNotifications[0].data, {
      type: 'ORDER_CANCELLED',
      status: 'CANCELLED',
      orderId: '9001',
      orderCode: 'ORD-20261212-9001',
      storeId: '384',
    });
    assert.equal(pushNotifications[0].idempotencyKey, 'order_cancelled:9001');
    console.log('✓ OrdersService.cancelOrder dispatches ORDER_CANCELLED FCM push & in-app notification');
  }

  // 17. IotEventDto & IotService.handleEvent handle HARDWARE_FAULT + faultCode early without creating an order
  {
    const faultPayload = await pipe.transform(
      {
        eventType: 'HARDWARE_FAULT',
        requestId: 'REQ-FAULT-001',
        faultCode: 'KEY_5_STUCK',
        battery: 92,
        rssi: -54,
        pressCount: 18,
      },
      { type: 'body', metatype: IotEventDto },
    );
    assert.equal(faultPayload.eventType, IotEventType.HARDWARE_FAULT);
    assert.equal(faultPayload.faultCode, 'KEY_5_STUCK');

    let orderCreatedCalled = false;
    const faultWsEvents: Array<{ target: string; event: string; payload: any }> = [];
    const createdNotifs: any[] = [];
    const mockPrisma: any = {
      store: {
        findUnique: async () => ({ ownerUserId: 10n, name: 'Đại Lý A' }),
      },
      ioTButton: {
        update: async () => ({}),
      },
      notification: {
        create: async ({ data }: any) => {
          createdNotifs.push(data);
          return data;
        },
      },
    };
    const mockOrdersService: any = {
      eventsGateway: {
        emitToAdmin: (event: string, payload: any) => faultWsEvents.push({ target: 'admin', event, payload }),
        emitToSystemStaff: (event: string, payload: any) => faultWsEvents.push({ target: 'system_staff', event, payload }),
        emitToHardwareOps: (event: string, payload: any) => faultWsEvents.push({ target: 'hardware_ops', event, payload }),
        emitToStore: (storeId: string, event: string, payload: any) => faultWsEvents.push({ target: `store:${storeId}`, event, payload }),
        emitToCustomer: (customerId: string, event: string, payload: any) => faultWsEvents.push({ target: `customer:${customerId}`, event, payload }),
      },
      handleButtonEvent: async () => {
        orderCreatedCalled = true;
        return {};
      },
    };

    const iotSvc = new IotService(mockPrisma, mockOrdersService);
    const res = await iotSvc.handleEvent(
      {
        buttonId: 410n,
        deviceId: 'SOB-000050',
        buttonCode: 'BTN-50',
        storeId: 384n,
        customerId: 228n,
      },
      faultPayload,
    );

    assert.equal(res.success, true);
    assert.equal(res.code, 'DEVICE_FAULT_RECORDED');
    assert.equal((res.data as any)?.faultType, 'KEY_5_STUCK');
    assert.equal(orderCreatedCalled, false, 'HARDWARE_FAULT must return early without creating an order');
    assert.equal(faultWsEvents.filter((e) => e.event === 'DEVICE_FAULT_ALERT').length, 5);
    assert.equal(createdNotifs.length, 1);
    assert.equal(createdNotifs[0].type, 'KEY_5_STUCK');
    console.log('✓ HARDWARE_FAULT DTO + early alert dispatch without order creation');
  }

  // 18. OrdersService.cancelOrder defaults cancelWindowSeconds fallback to 120s (not 60s)
  {
    let createdAt = new Date(Date.now() - 90 * 1000); // 90s elapsed (< 120s, > 60s)
    const mockRepo: any = {
      findOrderById: async () => ({
        orderId: 9002n,
        orderCode: 'ORD-20261221-9002',
        storeId: 384n,
        customerId: 228n,
        buttonId: 410n,
        orderStatus: 'PENDING',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 150000,
        createdAt,
        button: { cancelWindowSeconds: null },
        customer: { userId: 50n },
        store: { ownerUserId: 10n },
        items: [],
      }),
      cancelOrderAtomicTx: async () => ({
        orderId: 9002n,
        orderCode: 'ORD-20261221-9002',
        storeId: 384n,
        customerId: 228n,
        buttonId: 410n,
        orderStatus: 'CANCELLED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'COD',
        totalAmount: 150000,
        items: [],
      }),
    };

    const ordersSvc = new OrdersService(mockRepo, undefined, {
      emitToStore: () => { },
      emitToCustomer: () => { },
      emitToDriver: () => { },
    } as any);
    const cancelledAt90s = await ordersSvc.cancelOrder(9002n, 'Hủy ở giây thứ 90');
    assert.equal(cancelledAt90s.orderStatus, 'CANCELLED');

    createdAt = new Date(Date.now() - 130 * 1000); // 130s elapsed (> 120s default)
    await assert.rejects(
      () => ordersSvc.cancelOrder(9002n, 'Hủy quá 120s', { id: '50', userId: '50', role: 'CUSTOMER', customerProfileId: '228' }),
      (err: any) => err instanceof BadRequestException && /120 giây/.test(err.message),
    );
    console.log('✓ OrdersService.cancelOrder default cancelWindowSeconds fallback is 120s');
  }

  // 19. DeviceTemplatesService defaults cancelWindowSeconds to 120s (fallback & create)
  {
    let capturedTemplateInput: any = null;
    const mockDevicesRepo: any = {
      findTemplateByIdOrCode: async () => null,
      createTemplate: async (data: any) => {
        capturedTemplateInput = data;
        return {
          templateId: 77n,
          ...data,
          defaultProduct: null,
        };
      },
    };
    const mockGateway: any = {
      emitToStore: () => {},
      emitToAdmin: () => {},
    };
    const tmplSvc = new DeviceTemplatesService(mockDevicesRepo, mockGateway, {} as any);
    const tmplWater = await tmplSvc.getById('tmpl_water_20l', { role: 'SUPER_ADMIN', userId: '1' });
    const tmplGas = await tmplSvc.getById('tmpl_gas_12kg', { role: 'SUPER_ADMIN', userId: '1' });
    assert.equal(tmplWater.cancelWindowSeconds, 120);
    assert.equal(tmplGas.cancelWindowSeconds, 120);

    const created = await tmplSvc.create(
      { name: 'Template 120s Test' } as any,
      { role: 'STORE_OWNER', userId: '10', storeId: '384' },
    );
    assert.equal(capturedTemplateInput?.cancelWindowSeconds, 120);
    assert.equal(created.cancelWindowSeconds, 120);
    console.log('✓ DeviceTemplatesService defaults cancelWindowSeconds to 120s');
  }

  // 20. OrdersService dispatches FCM Push on claimOrder (SHIPPING) & completeDelivery (DELIVERED)
  {
    const pushCalls: Array<{ orderId: string; userId: string; status: string }> = [];
    const baseOrder = {
      orderId: 9003n,
      orderCode: 'ORD-20261224-9003',
      storeId: 384n,
      customerId: 228n,
      buttonId: 410n,
      orderStatus: 'READY_FOR_DELIVERY',
      paymentStatus: 'UNPAID',
      paymentMethod: 'COD',
      totalAmount: 120000,
      customer: { userId: 50n },
      store: { ownerUserId: 10n },
      items: [],
    };
    const mockRepo: any = {
      findOrderById: async () => baseOrder,
      claimOrderAtomicTx: async () => ({ ...baseOrder, orderStatus: 'SHIPPING', assignedDriverId: 10n }),
      completeDeliveryAtomicTx: async () => ({ ...baseOrder, orderStatus: 'DELIVERED', assignedDriverId: 10n }),
    };
    const mockGateway: any = {
      emitToStore: () => {},
      emitToCustomer: () => {},
      emitToDriver: () => {},
    };
    const mockNotifSvc: any = {
      sendOrderStatusChanged: async (formatted: any, userId: any, status: string) => {
        pushCalls.push({ orderId: String(formatted.orderId), userId: String(userId), status });
      },
    };
    const ordersSvc = new OrdersService(
      mockRepo,
      undefined,
      mockGateway,
      undefined,
      mockNotifSvc,
    );
    const storeUser = { id: '10', userId: '10', role: 'STORE_OWNER', storeId: '384' };
    await ordersSvc.claimOrder('9003', storeUser);
    await ordersSvc.completeDelivery('9003', { notes: 'Đã giao' } as any, storeUser);

    assert.equal(pushCalls.length, 2);
    assert.deepEqual(pushCalls[0], { orderId: '9003', userId: '50', status: 'SHIPPING' });
    assert.deepEqual(pushCalls[1], { orderId: '9003', userId: '50', status: 'DELIVERED' });
    console.log('✓ OrdersService dispatches FCM Push on claimOrder (SHIPPING) and completeDelivery (DELIVERED)');
  }

  // 21. OrdersService notifies Store Owner with ORDER_REFUND_REQUIRED when REJECTED order has REFUND_PENDING
  {
    const notifDispatched: any[] = [];
    const wsEvents: Array<{ storeId: string; event: string; payload: any }> = [];
    const paidPendingOrder = {
      orderId: 9004n,
      orderCode: 'ORD-20261224-9004',
      storeId: 384n,
      customerId: 228n,
      orderStatus: 'PENDING',
      paymentStatus: 'PAID',
      paymentMethod: 'PAYOS',
      totalAmount: 250000,
      customer: { userId: 50n },
      store: { ownerUserId: 10n },
      items: [],
    };
    const rejectedOrder = {
      ...paidPendingOrder,
      orderStatus: 'REJECTED',
      paymentStatus: 'REFUND_PENDING',
      failureNote: 'Hết bình nước tạm thời',
    };
    const mockRepo: any = {
      findOrderById: async () => paidPendingOrder,
      cancelOrderAtomicTx: async () => rejectedOrder,
    };
    const mockGateway: any = {
      emitToStore: (storeId: string, event: string, payload: any) => {
        wsEvents.push({ storeId, event, payload });
      },
      emitToCustomer: () => {},
    };
    const mockNotifSvc: any = {
      sendOrderStatusChanged: async () => {},
      createAndDispatchNotification: async (payload: any) => {
        notifDispatched.push(payload);
      },
    };
    const ordersSvc = new OrdersService(
      mockRepo,
      undefined,
      mockGateway,
      undefined,
      mockNotifSvc,
    );
    await ordersSvc.updateOrderStatus(
      '9004',
      'REJECTED' as any,
      { id: '10', userId: '10', role: 'STORE_OWNER', storeId: '384' },
      'Hết bình nước tạm thời',
    );

    assert.equal(notifDispatched.length, 1);
    assert.equal(notifDispatched[0].userId, 10n);
    assert.equal(notifDispatched[0].type, 'ORDER_REFUND_REQUIRED');
    assert.equal(notifDispatched[0].data.orderStatus, 'REJECTED');
    assert.equal(notifDispatched[0].data.paymentStatus, 'REFUND_PENDING');
    assert.match(notifDispatched[0].title, /từ chối/);

    const refundWs = wsEvents.find((e) => e.event === 'ORDER_REFUND_REQUIRED');
    assert.ok(refundWs, 'Expected ORDER_REFUND_REQUIRED WebSocket emit');
    assert.equal(refundWs!.payload.orderStatus, 'REJECTED');
    assert.equal(refundWs!.payload.paymentStatus, 'REFUND_PENDING');
    console.log('✓ OrdersService dispatches ORDER_REFUND_REQUIRED notification & WS on REJECTED REFUND_PENDING');
  }

  // 22. IotService.checkAndDispatchDeviceAlerts dispatches FCM Push via NotificationsService to Store & Customer
  {
    const fcmAlerts: any[] = [];
    const mockPrisma: any = {
      ioTButton: { update: async () => ({}) },
      store: {
        findUnique: async () => ({ ownerUserId: 10n, name: 'Đại Lý Nước A' }),
      },
      customerProfile: {
        findUnique: async () => ({ userId: 50n }),
      },
      notification: {
        create: async () => {
          throw new Error('Should use notificationsService.createAndDispatchNotification when injected');
        },
      },
    };
    const mockOrdersSvc: any = {
      eventsGateway: {
        emitToAdmin: () => {},
        emitToSystemStaff: () => {},
        emitToHardwareOps: () => {},
        emitToStore: () => {},
        emitToCustomer: () => {},
      },
    };
    const mockNotifSvc: any = {
      createAndDispatchNotification: async (payload: any) => {
        fcmAlerts.push(payload);
      },
    };
    const iotSvc = new IotService(mockPrisma, mockOrdersSvc, undefined, mockNotifSvc);
    await iotSvc.checkAndDispatchDeviceAlerts(
      {
        buttonId: 410n,
        deviceId: 'SOB-000410',
        buttonCode: 'SOB-000410',
        storeId: 384n,
        customerId: 228n,
      },
      {
        battery: 15,
        eventType: 'HARDWARE_FAULT',
        faultCode: 'KEY_STUCK',
      },
    );

    assert.equal(fcmAlerts.length, 2);
    assert.equal(fcmAlerts[0].userId, 10n);
    assert.equal(fcmAlerts[1].userId, 50n);
    assert.equal(fcmAlerts[0].data.type, 'DEVICE_FAULT_ALERT');
    assert.equal(fcmAlerts[1].data.type, 'DEVICE_FAULT_ALERT');
    console.log('✓ IotService.checkAndDispatchDeviceAlerts dispatches FCM Push to Store & Customer');
  }

  console.log('All iot-keypad-kit-multi-store tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
