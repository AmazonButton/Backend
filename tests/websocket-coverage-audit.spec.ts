import 'reflect-metadata';
import assert from 'node:assert/strict';
import { EventsGateway, WS_AUTH_REVOKE_CHANNEL, WS_EVENT_BROADCAST_CHANNEL } from '../src/websocket/events.gateway';
import { CategoriesService } from '../src/categories/categories.service';
import { ProductDiscountsService } from '../src/product-discounts/product-discounts.service';
import { StoresService } from '../src/stores/stores.service';
import { StoreStaffService } from '../src/store-staff/store-staff.service';
import { DriversService } from '../src/drivers/drivers.service';
import { DriverShiftsService } from '../src/driver-shifts/driver-shifts.service';
import { CustomersService } from '../src/customers/customers.service';
import { CustomerAddressesService } from '../src/customer-addresses/customer-addresses.service';
import { StoreCustomersService } from '../src/store-customers/store-customers.service';
import { AuthService } from '../src/auth/auth.service';
import { DeviceTemplatesService } from '../src/devices/device-templates.service';
import { ProvisioningService } from '../src/devices/provisioning.service';
import { WarrantyService } from '../src/warranty/warranty.service';
import { DevicesService } from '../src/devices/devices.service';
import { OrdersService } from '../src/orders/orders.service';
import { RentalsService } from '../src/rentals/rentals.service';
import { StoreSubscriptionsService } from '../src/store-subscriptions/store-subscriptions.service';
import { AdminService } from '../src/admin/admin.service';
import { BankVerificationService } from '../src/bank-verification/bank-verification.service';
import { StoreWalletService } from '../src/store-wallet/store-wallet.service';
import { CryptoService } from '../src/security/crypto.service';

function makeSpyGateway() {
  const events: Array<{ channel: string; target?: string | null; event: string; payload: any }> = [];
  const disconnected: Array<{ userId: string; reason: string }> = [];
  const gateway: any = {
    emitToStore: (storeId: string, event: string, payload: any) =>
      events.push({ channel: 'store', target: storeId, event, payload }),
    emitToCustomer: (customerId: string, event: string, payload: any) =>
      events.push({ channel: 'customer', target: customerId, event, payload }),
    emitToUser: (userId: string, event: string, payload: any) =>
      events.push({ channel: 'user', target: userId, event, payload }),
    emitToDriver: (driverId: string, event: string, payload: any) =>
      events.push({ channel: 'driver', target: driverId, event, payload }),
    emitToAdmin: (event: string, payload: any) =>
      events.push({ channel: 'admin', event, payload }),
    emitToSystemStaff: (event: string, payload: any) =>
      events.push({ channel: 'system_staff', event, payload }),
    emitToHardwareOps: (event: string, payload: any) =>
      events.push({ channel: 'devices:ops', event, payload }),
    emitGlobal: (event: string, payload: any) =>
      events.push({ channel: 'global', event, payload }),
    emitDeviceEvent: (storeId: string | null, customerId: string | null, event: string, payload: any) => {
      if (storeId) events.push({ channel: 'store', target: storeId, event, payload });
      if (customerId) events.push({ channel: 'customer', target: customerId, event, payload });
    },
    disconnectUserSockets: async (userId: string, reason: string) => {
      disconnected.push({ userId, reason });
    },
  };
  return { gateway, events, disconnected };
}

async function runTests() {
  console.log('Running websocket-coverage-audit.spec.ts...');

  // 1. EventsGateway: emitGlobal pub/sub + subscribe:store/customer allows ADMIN governance role
  {
    const published: Array<{ channel: string; message: string }> = [];
    const subscriptions = new Map<string, (raw: string) => void>();
    const serverEmits: Array<{ room?: string; event: string; payload: any }> = [];

    const gw = new EventsGateway();
    (gw as any).server = {
      emit: (event: string, payload: any) => serverEmits.push({ event, payload }),
      to: (room: string) => ({
        emit: (event: string, payload: any) => serverEmits.push({ room, event, payload }),
      }),
    };

    await gw.attachPubSubTransport({
      publish: async (channel: string, message: string) => {
        published.push({ channel, message });
      },
      subscribe: async (channel: string, handler: (raw: string) => void) => {
        subscriptions.set(channel, handler);
      },
    });

    assert.equal(subscriptions.has(WS_AUTH_REVOKE_CHANNEL), true);
    assert.equal(subscriptions.has(WS_EVENT_BROADCAST_CHANNEL), true);

    gw.emitGlobal('CATALOG_UPDATED', { storeId: '10', action: 'UPDATE' });
    assert.equal(serverEmits.some((e) => !e.room && e.event === 'CATALOG_UPDATED'), true);
    const pubMsg = published.find((p) => p.channel === WS_EVENT_BROADCAST_CHANNEL);
    assert.ok(pubMsg, 'emitGlobal must broadcast via Redis/PubSub channel');
    const parsed = JSON.parse(pubMsg!.message);
    assert.equal(parsed.global, true);
    assert.equal(parsed.event, 'CATALOG_UPDATED');

    // Simulate remote instance global broadcast arriving
    subscriptions.get(WS_EVENT_BROADCAST_CHANNEL)!(
      JSON.stringify({ originInstanceId: 'other-node', global: true, event: 'STORE_UPDATED', payload: { storeId: '22' } }),
    );
    assert.equal(serverEmits.some((e) => !e.room && e.event === 'STORE_UPDATED' && e.payload.storeId === '22'), true);

    // ADMIN role allowed in handleSubscribeStore & handleSubscribeCustomer
    const joinedRooms: string[] = [];
    const mockAdminClient: any = {
      id: 'sock-admin-1',
      data: { user: { userId: '1', role: 'ADMIN', tokenIat: 1000 } },
      join: (r: string) => joinedRooms.push(r),
      emit: () => {},
    };
    await gw.handleSubscribeStore(mockAdminClient, '384');
    await gw.handleSubscribeCustomer(mockAdminClient, '228');
    assert.equal(joinedRooms.includes('store_384'), true);
    assert.equal(joinedRooms.includes('customer_228'), true);
    console.log('✓ EventsGateway emitGlobal pub/sub, channel subscribe & ADMIN subscribe bypass verified');
  }

  // 2. CategoriesService & ProductDiscountsService emit catalog WS events
  {
    const { gateway, events } = makeSpyGateway();
    const catSvc = new CategoriesService(
      {
        isUserStoreManagerOrOwner: async () => true,
        findByStoreAndId: async () => null,
        create: async (d: any) => ({ categoryId: 11n, ...d, createdAt: new Date(), updatedAt: new Date() }),
        findById: async () => ({ categoryId: 11n, storeId: 384n, categoryName: 'Nuoc', status: 'ACTIVE' }),
        updateWithCycleCheckAtomicTx: async ({ data }: any) => ({ categoryId: 11n, storeId: 384n, status: 'ACTIVE', ...data }),
        update: async () => ({}),
      } as any,
      gateway,
    );
    const adminUser = { userId: '1', role: 'SUPER_ADMIN' };
    await catSvc.createCategory(adminUser, '384', { categoryName: 'Nuoc uong' });
    await catSvc.updateCategory(adminUser, '11', { categoryName: 'Nuoc ngot' });
    await catSvc.deleteCategory(adminUser, '11');
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'CATEGORY_CREATED'), true);
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'CATEGORY_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'CATEGORY_DELETED'), true);
    assert.equal(events.filter((e) => e.channel === 'global' && e.event === 'CATALOG_UPDATED').length, 3);

    events.length = 0;
    const discSvc = new ProductDiscountsService(
      {
        findProductById: async () => ({ productId: 55n, storeId: 384n, basePrice: 100000 }),
        countActiveOverlapping: async () => 0,
        create: async (d: any) => ({ discountId: 77n, ...d, createdAt: new Date(), updatedAt: new Date() }),
        findById: async () => ({
          discountId: 77n,
          productId: 55n,
          discountPercent: 10,
          startAt: new Date(Date.now() + 1000),
          endAt: new Date(Date.now() + 60000),
          status: 'ACTIVE',
          product: { storeId: 384n, basePrice: 100000 },
        }),
        update: async (_id: bigint, d: any) => ({ discountId: 77n, productId: 55n, ...d }),
        delete: async () => ({}),
      } as any,
      undefined,
      gateway,
    );
    await discSvc.createDiscount(adminUser, '55', {
      discountPercent: 10,
      startAt: new Date(Date.now() + 1000).toISOString(),
      endAt: new Date(Date.now() + 60000).toISOString(),
    });
    await discSvc.updateDiscount(adminUser, '77', { discountPercent: 15 });
    await discSvc.deleteDiscount(adminUser, '77');
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'DISCOUNT_CREATED'), true);
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'DISCOUNT_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'DISCOUNT_DELETED'), true);
    console.log('✓ CategoriesService & ProductDiscountsService emit store, admin & global CATALOG_UPDATED');
  }

  // 3. StoresService logo upload/remove, StoreStaffService, DriversService & DriverShiftsService
  {
    const { gateway, events, disconnected } = makeSpyGateway();
    const storesSvc = new StoresService(
      {} as any,
      {
        findStoreByOwner: async () => ({ storeId: 384n }),
        findStoreForMe: async () => ({
          storeId: 384n,
          ownerUserId: 10n,
          name: 'Tap Hoa A',
          code: 'ST384',
          phone: '090',
          address: '1 Le Loi',
          status: 'ACTIVE',
          logoUrl: 'https://cdn/logo.png',
          logoPublicId: 'p1',
          subscriptions: [],
        }),
        updateStore: async () => ({}),
      } as any,
      undefined,
      {
        uploadImageBuffer: async () => ({ secureUrl: 'https://cdn/logo2.png', publicId: 'p2' }),
        deleteAssetBestEffort: async () => {},
      } as any,
      gateway,
    );
    await storesSvc.uploadStoreLogo({ userId: '10', role: 'STORE_OWNER', storeId: '384' }, { buffer: Buffer.from('img') } as any);
    await storesSvc.removeStoreLogo({ userId: '10', role: 'STORE_OWNER', storeId: '384' });
    assert.equal(events.filter((e) => e.channel === 'store' && e.event === 'STORE_UPDATED').length, 2);
    assert.equal(events.filter((e) => e.channel === 'admin' && e.event === 'STORE_UPDATED').length, 2);

    events.length = 0;
    const staffSvc = new StoreStaffService(
      {
        findStore: async () => ({ storeId: 384n, ownerUserId: 10n }),
        findStaffById: async () => ({
          storeStaffId: 9n,
          staffId: 9n,
          storeId: 384n,
          userId: 71n,
          roleId: 2n,
          role: { roleId: 2n, roleCode: 'STAFF', roleName: 'Staff' },
          status: 'ACTIVE',
          store: { ownerUserId: 10n },
          user: { userId: 71n, fullName: 'NV A', email: 'nv@a.vn' },
        }),
        deleteStaff: async () => ({
          storeStaffId: 9n,
          staffId: 9n,
          storeId: 384n,
          userId: 71n,
          roleId: 2n,
          role: { roleId: 2n, roleCode: 'STAFF', roleName: 'Staff' },
          status: 'TERMINATED',
          store: { ownerUserId: 10n },
        }),
      } as any,
      gateway,
    );
    await staffSvc.deleteStaff('9', { userId: '10', role: 'STORE_OWNER', storeId: '384' });
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'STORE_STAFF_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'user' && e.target === '71' && e.event === 'STORE_STAFF_UPDATED'), true);
    assert.equal(disconnected.some((d) => d.userId === '71'), true);

    events.length = 0;
    const drvSvc = new DriversService(
      {
        driverDuty: {
          upsert: async () => ({
            driverId: 88n,
            storeId: 384n,
            status: 'ONLINE',
            lastSeenAt: new Date(),
            driver: { userId: 88n, fullName: 'Tai Xe', phone: '090' },
          }),
        },
      } as any,
      gateway,
    );
    await drvSvc.updateMyDuty({ userId: '88', storeId: '384' }, { status: 'ONLINE' } as any);
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'DRIVER_DUTY_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'driver' && e.target === '88' && e.event === 'DRIVER_DUTY_UPDATED'), true);

    events.length = 0;
    const shiftsSvc = new DriverShiftsService(
      {
        driverShift: {
          findFirst: async () => null,
          create: async () => ({ shiftId: 5n, driverId: 88n, storeId: 384n, status: 'OPEN', startedAt: new Date(), handoverCode: 'HO-1' }),
        },
        order: { findMany: async () => [], count: async () => 0 },
      } as any,
      gateway,
    );
    await shiftsSvc.startShift({ userId: '88', storeId: '384' });
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'DRIVER_SHIFT_UPDATED' && e.payload.action === 'STARTED'), true);
    assert.equal(events.some((e) => e.channel === 'driver' && e.target === '88' && e.event === 'DRIVER_SHIFT_UPDATED'), true);
    console.log('✓ StoresService logo, StoreStaffService, DriversService & DriverShiftsService WS verified');
  }

  // 4. CustomersService, CustomerAddressesService, StoreCustomersService & AuthService
  {
    const { gateway, events, disconnected } = makeSpyGateway();
    const custSvc = new CustomersService(
      {
        getCustomerProfileByUserId: async () => ({ customerId: 228n }),
        createCustomerBankAccount: async (d: any) => ({ id: 12n, ...d, verificationStatus: 'UNVERIFIED', createdAt: new Date() }),
        findCustomerBankAccountById: async () => ({ id: 12n, customerId: 228n, verificationStatus: 'UNVERIFIED' }),
        deleteCustomerBankAccount: async () => ({}),
      } as any,
      undefined,
      gateway,
    );
    await custSvc.addBankAccount(
      { userId: '50' },
      { bankBin: '970422', bankCode: 'MB', bankName: 'MBBank', accountNumber: '0901234567', accountName: 'NGUYEN VAN A' } as any,
    );
    await custSvc.deleteBankAccount({ userId: '50' }, '12');
    assert.equal(events.filter((e) => e.channel === 'customer' && e.event === 'CUSTOMER_BANK_ACCOUNT_UPDATED').length, 2);

    events.length = 0;
    const addrSvc = new CustomerAddressesService(
      {
        createAddressTx: async (_cid: bigint, d: any) => ({ addressId: 33n, customerId: 228n, ...d, latitude: 10.85, longitude: 106.77, isDefault: true }),
      } as any,
      gateway,
    );
    await addrSvc.createAddress(
      { userId: '50', customerProfileId: '228' },
      { recipientName: 'A', phone: '0901112222', addressDetail: '1 Le Loi', ward: 'W', district: 'D', province: 'HCMC', latitude: 10.85, longitude: 106.77 } as any,
    );
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'CUSTOMER_ADDRESS_UPDATED'), true);

    events.length = 0;
    const scSvc = new StoreCustomersService(
      {
        findStoreCustomer: async () => ({ storeId: 384n, customerId: 228n, customer: { userId: 50n } }),
        updateStoreCustomerStatus: async () => ({ storeId: 384n, customerId: 228n, status: 'BLOCKED', customer: { userId: 50n, user: { fullName: 'A' } } }),
        getCustomerStoreStats: async () => ({ totalOrders: 0, totalSpent: 0 }),
      } as any,
      gateway,
    );
    await scSvc.updateCustomerStatus('384', '228', 'BLOCKED', { role: 'SUPER_ADMIN' });
    assert.equal(events.some((e) => e.channel === 'store' && e.event === 'STORE_CUSTOMER_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'STORE_CUSTOMER_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'user' && e.target === '50' && e.event === 'STORE_CUSTOMER_UPDATED'), true);

    events.length = 0;
    const authSvc = new AuthService(
      {} as any,
      {
        atomicResetPasswordWithOtpTx: async () => ({ success: true, userId: 50n }),
        findById: async () => ({ userId: 50n, email: 'a@b.c', fullName: 'Old', ownedStores: [], customerProfile: { customerId: 228n }, status: 'ACTIVE' }),
        updateProfile: async (_u: bigint, d: any) => ({
          userId: 50n,
          email: 'a@b.c',
          fullName: d.fullName || 'New',
          ownedStores: [],
          customerProfile: { customerId: 228n },
          status: 'ACTIVE',
        }),
      } as any,
      {} as any,
      undefined,
      undefined,
      gateway,
    );
    await authSvc.resetPassword({ token: 'tok-123', newPassword: 'NewPassword123!' } as any);
    assert.equal(disconnected.some((d) => d.userId === '50'), true);
    await authSvc.updateProfile(50n, { fullName: 'New Name' });
    assert.equal(events.some((e) => e.channel === 'user' && e.target === '50' && e.event === 'PROFILE_UPDATED'), true);
    console.log('✓ CustomersService, CustomerAddressesService, StoreCustomersService & AuthService WS verified');
  }

  // 5. DeviceTemplatesService, ProvisioningService, WarrantyService & DevicesService
  {
    const { gateway, events } = makeSpyGateway();
    const tplSvc = new DeviceTemplatesService(
      {
        findTemplateByCode: async () => null,
        createTemplate: async (d: any) => ({ templateId: 6n, ...d }),
      } as any,
      gateway,
      {} as any,
    );
    await tplSvc.create({ code: 'TPL-1', name: 'Gas', singlePressAction: 'CREATE_ORDER' } as any, { userId: '1', role: 'SUPER_ADMIN' });
    assert.equal(events.some((e) => e.channel === 'devices:ops' && e.event === 'device:template_updated'), true);

    events.length = 0;
    const provSvc = new ProvisioningService(
      {
        findButtonByIdentifier: async () => ({
          buttonId: 410n,
          deviceId: 'SOB-000068',
          storeId: 384n,
          custodyStoreId: 384n,
          customerId: 228n,
        }),
        factoryResetAtomicTx: async () => ({}),
      } as any,
      new CryptoService(),
      gateway,
    );
    await provSvc.factoryReset('SOB-000068', { userId: '1', role: 'SYSTEM_STAFF' });
    assert.equal(events.some((e) => e.channel === 'devices:ops' && e.event === 'DEVICE_FACTORY_RESET'), true);
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'DEVICE_FACTORY_RESET'), true);

    events.length = 0;
    const warrSvc = new WarrantyService(
      {
        lockDeviceAtomicTx: async () => ({
          ticketId: 1n,
          ticketCode: 'WRT-1',
          buttonId: 410n,
          storeId: 384n,
          customerId: 228n,
          reportedByUserId: 50n,
          status: 'LOCKED_REFUND_PENDING',
          faultGroup: 'GROUP_A',
          faultCode: 'BROKEN',
        }),
      } as any,
      gateway,
    );
    await warrSvc.lockDevice('1', { userId: '1', role: 'SYSTEM_STAFF' }, 'broken');
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'WARRANTY_TICKET_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'devices:ops' && e.event === 'WARRANTY_TICKET_UPDATED'), true);

    events.length = 0;
    const devSvc = new DevicesService(
      {
        findByIdentifier: async () => ({ buttonId: 410n, deviceId: 'SOB-000068', storeId: 384n, customerId: 228n, status: 'ACTIVE', buttonProducts: [] }),
        update: async (_id: bigint, d: any) => ({ buttonId: 410n, deviceId: 'SOB-000068', storeId: 384n, customerId: 228n, ...d, buttonProducts: [] }),
      } as any,
      gateway,
    );
    await devSvc.toggleStatus('SOB-000068', 'INACTIVE', { userId: '1', role: 'SUPER_ADMIN' });
    assert.equal(events.some((e) => e.channel === 'devices:ops' && e.event === 'device:status_changed'), true);
    console.log('✓ DeviceTemplatesService, ProvisioningService, WarrantyService & DevicesService WS verified');
  }

  // 6. OrdersService delivery, RentalsService return, StoreSubscriptions, Admin, BankVerification & StoreWallet
  {
    const { gateway, events } = makeSpyGateway();
    const ordSvc = new OrdersService(
      {
        completeDeliveryAtomicTx: async () => ({
          orderId: 99n,
          orderCode: 'ORD-99',
          storeId: 384n,
          customerId: 228n,
          assignedDriverId: 88n,
          orderStatus: 'DELIVERED',
          items: [],
        }),
      } as any,
      undefined,
      gateway,
    );
    await ordSvc.completeDelivery('99', {} as any, { userId: '88', role: 'STORE_OWNER', storeId: '384' });
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'ORDER_DELIVERED'), true);
    assert.equal(events.some((e) => e.channel === 'driver' && e.target === '88' && e.event === 'ORDER_DELIVERED'), true);

    events.length = 0;
    const rntSvc = new RentalsService(
      {
        findRentalById: async () => ({
          rentalId: 75n,
          rentalCode: 'RNT-75',
          customerId: 228n,
          fulfillmentStoreId: 384n,
          customer: { userId: 50n },
          buttons: [{ buttonId: 410n }],
        }),
        createReturnRequestTx: async () => ({
          returnId: 12n,
          returnCode: 'RET-12',
          status: 'PENDING_RECEIPT',
          createdAt: new Date(),
        }),
      } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      gateway,
    );
    await rntSvc.createReturnRequest('75', '410', { userId: '50', role: 'CUSTOMER', customerProfileId: '228' });
    assert.equal(events.some((e) => e.channel === 'customer' && e.target === '228' && e.event === 'RENTAL_RETURN_REQUESTED'), true);
    assert.equal(events.some((e) => e.channel === 'devices:ops' && e.event === 'RENTAL_RETURN_REQUESTED'), true);

    events.length = 0;
    const subSvc = new StoreSubscriptionsService(
      {
        findPlanById: async () => ({ planId: 2n, planCode: 'PRO_30', price: 99000, isActive: true }),
        subscribeWithWalletAtomicTx: async () => ({ subscriptionId: 1n, status: 'ACTIVE' }),
      } as any,
      { getOrCreateStoreWallet: async () => ({ walletId: 5n }) } as any,
      undefined,
      gateway,
    );
    await subSvc.subscribeWithWallet('384', '2');
    assert.equal(events.some((e) => e.channel === 'store' && e.target === '384' && e.event === 'STORE_SUBSCRIPTION_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'store' && e.target === '384' && e.event === 'WALLET_UPDATED'), true);

    events.length = 0;
    const adminSvc = new AdminService(
      {
        findStoreById: async () => ({ storeId: 384n, ownerUserId: 10n, status: 'PENDING' }),
        approveStore: async () => ({ storeId: 384n, ownerUserId: 10n, status: 'ACTIVE', name: 'Tap Hoa A' }),
      } as any,
      undefined,
      undefined,
      gateway,
    );
    await adminSvc.approveStore('384', { userId: '1', role: 'SUPER_ADMIN' });
    assert.equal(events.some((e) => e.channel === 'user' && e.target === '10' && e.event === 'STORE_STATUS_CHANGED'), true);
    assert.equal(events.some((e) => e.channel === 'admin' && e.event === 'STORE_STATUS_CHANGED'), true);

    events.length = 0;
    const bvSvc = new BankVerificationService(
      { store: { findUnique: async () => ({ storeId: 384n, ownerUserId: 10n }) } } as any,
      {
        findBankAccountById: async () => ({ id: 5n, storeId: 384n }),
        setDefaultBankAccount: async () => ({}),
      } as any,
      {} as any,
      undefined,
      gateway,
    );
    await bvSvc.setDefaultBankAccount(10n, 384n, 5n, 'SUPER_ADMIN');
    assert.equal(events.some((e) => e.channel === 'store' && e.target === '384' && e.event === 'STORE_BANK_ACCOUNT_UPDATED'), true);

    events.length = 0;
    const walletSvc = new StoreWalletService(
      {
        $transaction: async (cb: any) =>
          cb({
            $executeRawUnsafe: async () => 1,
            $executeRaw: async () => 1,
            $queryRawUnsafe: async () => [{ wallet_id: 5n, balance: '100000' }],
            $queryRaw: async () => [{ wallet_id: 5n, balance: '100000' }],
            storeWallet: {
              findUnique: async () => ({ walletId: 5n, balance: '100000' }),
              update: async ({ data }: any) => ({ walletId: 5n, balance: data.balance }),
            },
            walletTransaction: {
              findFirst: async () => null,
              create: async () => ({}),
            },
          }),
      } as any,
      undefined,
      undefined,
      undefined,
      gateway,
    );
    await walletSvc.creditOrderRevenue('384', 50000, 'ORD-99');
    assert.equal(events.some((e) => e.channel === 'store' && e.target === '384' && e.event === 'WALLET_UPDATED'), true);
    assert.equal(events.some((e) => e.channel === 'admin' && e.event === 'WALLET_UPDATED'), true);
    console.log('✓ OrdersService, RentalsService, StoreSubscriptions, Admin, BankVerification & StoreWallet WS verified');
  }

  console.log('All websocket-coverage-audit tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
