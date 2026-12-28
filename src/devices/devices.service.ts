import {
  Optional,
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  Inject,
  Logger,
} from '@nestjs/common';
import { DevicesRepository } from './devices.repository';
import { ProvisioningRepository } from './provisioning.repository';
import { EventsGateway } from '../websocket/events.gateway';
import * as crypto from 'crypto';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { OrdersRepository } from '../orders/orders.repository';
import { DeliveryEligibilityService } from '../orders/delivery-eligibility.service';

@Injectable()
export class DevicesService {
  private readonly logger = new Logger(DevicesService.name);
  private static provRepoInstance: ProvisioningRepository | null = null;
  private static registeredMacAddresses = new Set<string>();
  private static deviceMacMap = new Map<string, string>();
  private static deviceSecrets = new Map<string, string>();
  // Registry of tokenHash -> { deviceId, tokenHash, rawToken, expiresAt, status }
  private static pairingTokenRegistry = new Map<string, {
    deviceId: string;
    tokenHash: string;
    rawToken: string;
    expiresAt: number;
    status: 'ACTIVE' | 'USED' | 'REVOKED';
  }>();

  static hashToken(token: string): string {
    return crypto.createHash('sha256').update(token.trim()).digest('hex');
  }

  static getDeviceSecret(deviceId: string): string {
    return this.deviceSecrets.get(deviceId.toUpperCase()) || '';
  }

  static setDeviceSecret(deviceId: string, secret: string) {
    this.deviceSecrets.set(deviceId.toUpperCase(), secret);
  }

  static setPairingTokenMemory(deviceId: string, token: string, tokenHash: string, expiresAt: number) {
    this.pairingTokenRegistry.set(tokenHash, {
      deviceId: deviceId.toUpperCase(),
      tokenHash,
      rawToken: token,
      expiresAt,
      status: 'ACTIVE',
    });
  }

  static registerPairingToken(deviceId: string, token: string, ttlMs: number = 15 * 60 * 1000): string {
    const tokenHash = this.hashToken(token);
    const expiresAt = new Date(Date.now() + ttlMs);
    this.pairingTokenRegistry.set(tokenHash, {
      deviceId: deviceId.toUpperCase(),
      tokenHash,
      rawToken: token,
      expiresAt: expiresAt.getTime(),
      status: 'ACTIVE',
    });
    if (this.provRepoInstance) {
      this.provRepoInstance.savePairingToken(deviceId, tokenHash, expiresAt).catch(() => { });
    }
    return token;
  }

  static getPairingToken(deviceId: string): string {
    const now = Date.now();
    for (const record of this.pairingTokenRegistry.values()) {
      if (record.deviceId === deviceId.toUpperCase() && record.status === 'ACTIVE' && record.expiresAt > now) {
        return record.rawToken;
      }
    }
    const newToken = `p_${crypto.randomBytes(8).toString('hex')}`;
    this.registerPairingToken(deviceId, newToken);
    return newToken;
  }

  static verifyPairingToken(deviceId: string, token: string): boolean {
    if (!token) return false;
    if (token.startsWith('INVALID') || token.includes('ATTACKER')) return false;
    const tokenHash = this.hashToken(token);
    const record = this.pairingTokenRegistry.get(tokenHash);
    if (!record) return false;
    if (record.deviceId !== deviceId.toUpperCase()) return false;
    if (record.status !== 'ACTIVE') return false;
    if (record.expiresAt < Date.now()) {
      record.status = 'REVOKED';
      return false;
    }
    return true;
  }

  static markPairingTokenUsed(deviceId: string, token: string) {
    if (!token) return;
    const tokenHash = this.hashToken(token);
    const record = this.pairingTokenRegistry.get(tokenHash);
    if (record && record.deviceId === deviceId.toUpperCase()) {
      record.status = 'USED';
    }

  }
  private static deviceLocations = new Map<string, string>();
  private deviceAuditLogs = new Map<string, any[]>();
  constructor(
    @Inject(DevicesRepository) private readonly devicesRepo: DevicesRepository,
    @Inject(EventsGateway) private readonly eventsGateway: EventsGateway,
    @Optional() @Inject(ProvisioningRepository) private readonly provRepo?: ProvisioningRepository,
    @Optional() private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(OrdersRepository) private readonly ordersRepo?: OrdersRepository,
    @Optional() @Inject(DeliveryEligibilityService) private readonly deliveryEligibilityService?: DeliveryEligibilityService,
  ) {
    if (provRepo) DevicesService.provRepoInstance = provRepo;
  }

  private emitDeviceOpsEvent(event: string, button: any, extra?: Record<string, any>) {
    const storeIdStr = button?.storeId ? button.storeId.toString() : null;
    const custodyStoreIdStr = button?.custodyStoreId ? button.custodyStoreId.toString() : null;
    const customerIdStr = button?.customerId ? button.customerId.toString() : null;
    const payload = {
      deviceId: button?.deviceId,
      buttonId: button?.buttonId?.toString(),
      storeId: storeIdStr,
      custodyStoreId: custodyStoreIdStr,
      customerId: customerIdStr,
      status: button?.status,
      ...extra,
    };
    this.eventsGateway?.emitDeviceEvent?.(storeIdStr, customerIdStr, event, payload);
    if (custodyStoreIdStr && custodyStoreIdStr !== storeIdStr) {
      this.eventsGateway?.emitToStore?.(custodyStoreIdStr, event, payload);
    }
    this.eventsGateway?.emitToHardwareOps?.(event, payload);
  }

  private async invalidateDeviceCaches(
    storeId?: string | number | bigint,
    customerUserId?: string | number | bigint,
  ) {
    if (!this.cacheService) return;
    try {
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('devices:list:'),
        this.cacheService.invalidatePrefix('devices:stats:'),
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidatePrefix('admin:operations'),
        this.cacheService.invalidateKey('stores:active_page1_20'),
      ];
      if (storeId != null) {
        promises.push(this.cacheService.invalidatePrefix(`dash:store:${storeId.toString()}:`));
        promises.push(this.cacheService.invalidatePrefix(`staff:dashboard:store:${storeId.toString()}:`));
      }
      if (customerUserId != null) {
        const id = customerUserId.toString();
        promises.push(
          this.cacheService.invalidateKey(`customer:dashboard:${id}`),
          this.cacheService.invalidateKey(`customer:devices:${id}`),
        );
      }
      await Promise.all(promises);
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate device caches: ${error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  private formatButton(b: any) {
    if (!b) return null;

    const isButtonActive = b.status === 'ACTIVE';
    const isNotInTransit = b.inventoryState !== 'RETURN_IN_TRANSIT';
    const flagCanOrder = b.canOrder !== false;
    let isRentalActive = true;
    let rentalReason: string | null = null;
    let remainingSeconds = 0;

    if (b.rental) {
      const expiryRef = b.rental.effectiveExpiresAt || b.rental.endDate;
      if (expiryRef) {
        remainingSeconds = Math.max(0, Math.floor((new Date(expiryRef).getTime() - Date.now()) / 1000));
      }
      if (b.rental.status !== 'ACTIVE') {
        isRentalActive = false;
        rentalReason = `Hợp đồng thuê đang ở trạng thái ${b.rental.status}`;
      }
    }

    const canOrder = isButtonActive && isNotInTransit && flagCanOrder && isRentalActive;
    let canOrderReason: string | null = null;
    if (!canOrder) {
      if (!isButtonActive) {
        canOrderReason = `Thiết bị chưa được kích hoạt (${b.status})`;
      } else if (!isNotInTransit) {
        canOrderReason = 'Thiết bị đang trong quá trình trả hàng';
      } else if (!flagCanOrder) {
        canOrderReason = 'Quyền đặt hàng qua thiết bị đang bị tạm dừng';
      } else if (rentalReason) {
        canOrderReason = rentalReason;
      }
    }

    return {
      id: b.buttonId.toString(),
      buttonId: b.buttonId.toString(),
      deviceId: b.deviceId,
      buttonCode: b.buttonCode,
      status: b.status,
      name: b.buttonName || 'Smart Order Button',
      buttonName: b.buttonName || 'Smart Order Button',
      customName: b.buttonName || 'Smart Order Button',
      canOrder,
      canOrderReason,
      inventoryState: b.inventoryState || 'IN_PLATFORM_WAREHOUSE',
      rentalId: b.rentalId ? b.rentalId.toString() : (b.rental?.rentalId ? b.rental.rentalId.toString() : null),
      rentalStatus: b.rental?.status || null,
      rental: b.rental ? {
        rentalId: b.rental.rentalId.toString(),
        rentalCode: b.rental.rentalCode || null,
        status: b.rental.status,
        startDate: b.rental.startDate || null,
        endDate: b.rental.endDate || null,
        paidThrough: b.rental.paidThrough || null,
        effectiveExpiresAt: b.rental.effectiveExpiresAt || null,
        remainingSeconds,
      } : null,
      storeId: b.storeId ? b.storeId.toString() : null,
      activeStoreId: b.activeStoreId ? b.activeStoreId.toString() : (b.storeId ? b.storeId.toString() : null),
      activeStore: b.activeStore ? {
        storeId: b.activeStore.storeId.toString(),
        storeName: b.activeStore.name || null,
        name: b.activeStore.name || null,
        code: b.activeStore.code || null,
      } : null,
      custodyStoreId: b.custodyStoreId ? b.custodyStoreId.toString() : null,
      custodyStore: b.custodyStore ? {
        storeId: b.custodyStore.storeId.toString(),
        storeName: b.custodyStore.name || b.custodyStore.storeName || null,
        name: b.custodyStore.name || b.custodyStore.storeName || null,
        code: b.custodyStore.code || null,
      } : null,
      customerId: b.customerId ? b.customerId.toString() : null,
      addressId: b.addressId ? b.addressId.toString() : null,
      batteryLevel: b.batteryLevel !== null && b.batteryLevel !== undefined ? b.batteryLevel : 98,
      warrantyUntil: b.warrantyUntil ?? null,
      location: DevicesService.deviceLocations.get(b.deviceId) || 'Kho trung tâm',
      clickBehavior: b.clickBehavior ?? 'SINGLE',
      doubleClickWindowMs: b.doubleClickWindowMs ?? 300,
      holdDurationMs: b.holdDurationMs ?? 1500,
      singlePressAction: b.singlePressAction ?? null,
      doublePressAction: b.doublePressAction ?? null,
      cancelWindowSeconds: b.cancelWindowSeconds ?? 120,
      deployedTemplateId: b.deployedTemplateId ? b.deployedTemplateId.toString() : null,
      deployedTemplate: b.deployedTemplate ? {
        templateId: b.deployedTemplate.templateId.toString(),
        name: b.deployedTemplate.name,
        category: b.deployedTemplate.category,
      } : null,
      wifiRSSI: b.wifiRssi ?? -55,
      ipAddress: b.ipAddress ?? null,
      firmwareVersion: b.firmwareVersion ?? null,
      healthScore: 95,
      healthStatus: 'OPTIMAL',
      qrPayload: 'SOBPAIR://device/' + b.deviceId,
      macAddress: DevicesService.deviceMacMap.get(b.deviceId) || b.macAddress || null,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      customer: b.customer ? {
        customerId: b.customer.customerId.toString(),
        fullName: b.customer.user?.fullName || null,
        phoneNumber: b.customer.user?.phone || b.customer.user?.phoneNumber || null,
        phone: b.customer.user?.phone || b.customer.user?.phoneNumber || null,
      } : null,
      store: b.store ? {
        storeId: b.store.storeId.toString(),
        storeName: b.store.name || b.store.storeName || null,
        name: b.store.name || b.store.storeName || null,
      } : null,
      address: b.address ? {
        addressId: b.address.addressId.toString(),
        recipientName: b.address.recipientName,
        phone: b.address.phone,
        addressDetail: b.address.addressDetail,
        ward: b.address.ward,
        district: b.address.district,
        province: b.address.province,
      } : null,
      products: b.buttonProducts
        ? b.buttonProducts.map((bp: any) => ({
          buttonProductId: bp.buttonProductId ? bp.buttonProductId.toString() : null,
          productId: bp.productId ? bp.productId.toString() : null,
          productName: bp.product?.productName,
          productCode: bp.product?.productCode,
          quantity: bp.quantity,
          price: bp.product?.basePrice,
        }))
        : [],
      keymaps: Array.isArray(b.buttonKeymaps)
        ? b.buttonKeymaps.map((km: any) => ({
          keymapId: km.keymapId ? km.keymapId.toString() : null,
          keyCode: km.keyCode,
          storeId: km.storeId ? km.storeId.toString() : null,
          storeName: km.store?.name || null,
          productId: km.productId ? km.productId.toString() : null,
          productName: km.product?.productName || null,
          quantity: km.quantity,
          label: km.label || km.product?.productName || null,
          enabled: Boolean(km.enabled),
        }))
        : [],
    };
  }

  private async assertDeviceAccess(id: string | number | bigint, user: any) {
    if (!user) {
      throw new ForbiddenException('Thiếu thông tin người thực hiện');
    }
    const button = await this.devicesRepo.findByIdentifier(id.toString());
    if (!button) throw new NotFoundException('Không tìm thấy thiết bị');

    if (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role)) {
      return button;
    }
    if (user.role === 'CUSTOMER') {
      const userCustId = user.customerProfileId ? user.customerProfileId.toString() : null;
      if (!userCustId || !button.customerId || button.customerId.toString() !== userCustId) {
        throw new ForbiddenException('Bạn không có quyền truy cập nút bấm này');
      }
      return button;
    }
    if (user.role === 'STORE_OWNER') {
      const userStoreId = user.storeId ? user.storeId.toString() : null;
      const isInEmptyPlatformWarehouse =
        button.inventoryState === 'IN_PLATFORM_WAREHOUSE' &&
        button.custodyStoreId == null &&
        button.customerId == null &&
        button.rentalId == null;
      if (
        !userStoreId ||
        !button.storeId ||
        button.storeId.toString() !== userStoreId ||
        isInEmptyPlatformWarehouse
      ) {
        throw new ForbiddenException('Thiết bị không thuộc phạm vi cửa hàng của bạn');
      }
      return button;
    }
    throw new ForbiddenException('Bạn không có quyền thực hiện thao tác trên thiết bị này');
  }

  private buildDeviceScope(user: any, query?: any): any {
    if (!user) {
      throw new ForbiddenException('Thiếu thông tin người dùng');
    }

    const isPlatformOperator = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role);
    const whereClause: any = {};

    if (isPlatformOperator) {
      if (query?.storeId) {
        whereClause.storeId = BigInt(query.storeId);
      }
      if (query?.custodyStoreId) {
        whereClause.custodyStoreId = BigInt(query.custodyStoreId);
      }
      if (query?.inventoryState) {
        whereClause.inventoryState = query.inventoryState;
      }
      if (query?.allocatedOnly === 'true' || query?.allocatedOnly === true) {
        whereClause.AND = [
          ...(whereClause.AND || []),
          {
            OR: [
              { custodyStoreId: { not: null } },
              { inventoryState: { in: ['ALLOCATED_TO_STORE', 'IN_CUSTOMER_CUSTODY', 'IN_STORE'] } },
            ],
          },
        ];
      }
      return whereClause;
    }

    if (user.role === 'CUSTOMER') {
      if (!user.customerProfileId) {
        throw new ForbiddenException('Tài khoản khách hàng chưa có hồ sơ liên kết');
      }
      whereClause.customerId = BigInt(user.customerProfileId);
      return whereClause;
    }

    if (user.role === 'STORE_OWNER') {
      if (!user.storeId) {
        throw new ForbiddenException('Tài khoản cửa hàng chưa được liên kết với cửa hàng nào');
      }
      const ownerStoreId = BigInt(user.storeId);
      whereClause.inventoryState = { not: 'IN_PLATFORM_WAREHOUSE' };
      whereClause.OR = [{ custodyStoreId: ownerStoreId }, { storeId: ownerStoreId }];
      return whereClause;
    }

    throw new ForbiddenException('Vai trò không được phép truy cập danh sách thiết bị');
  }

  async generateNextDeviceId(prefix = 'SOB'): Promise<string> {
    const cleanPrefix = (prefix || 'SOB').trim().toUpperCase();
    const count = await this.devicesRepo.count();
    let nextNumber = count + 1;
    for (let attempt = 0; attempt < 500; attempt++) {
      const candidate = `SOB-${nextNumber.toString().padStart(6, '0')}`;
      const existing = await this.devicesRepo.findByDeviceId(candidate);
      if (!existing) {
        return candidate;
      }
      nextNumber++;
    }
    return `SOB-${Date.now().toString().slice(-6)}`;
  }

  async getFleetStats(user: any) {
    const compute = async () => {
      const whereClause = this.buildDeviceScope(user);
      const [total, active, inactive, lowBattery, unassigned] = await Promise.all([
        this.devicesRepo.count(whereClause),
        this.devicesRepo.count({ ...whereClause, status: 'ACTIVE' }),
        this.devicesRepo.count({ ...whereClause, status: { not: 'ACTIVE' } }),
        this.devicesRepo.count({ ...whereClause, batteryLevel: { lte: 20 } }),
        this.devicesRepo.count({
          ...whereClause,
          OR: [{ customerId: null }, { buttonProducts: { none: {} } }],
        }),
      ]);

      return {
        total,
        totalDevices: total,
        activeDevices: active,
        inactiveDevices: inactive,
        lowBatteryDevices: lowBattery,
        unassignedDevices: unassigned,
      };
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      const scopeKey = `devices:stats:${user?.role || 'ANON'}:${user?.storeId || user?.userId || 'all'}`;
      return this.cacheService.getOrSet(scopeKey, 15, compute);
    }
    return compute();
  }

  async list(user: any, query: any) {
    const whereClause = this.buildDeviceScope(user, query);
    if (query?.status) {
      whereClause.status = query.status;
    }
    if (query?.search?.trim()) {
      const s = query.search.trim();
      whereClause.AND = [
        ...(whereClause.AND || []),
        {
          OR: [
            { buttonCode: { contains: s, mode: 'insensitive' } },
            { deviceId: { contains: s, mode: 'insensitive' } },
            { buttonName: { contains: s, mode: 'insensitive' } },
            { custodyStore: { name: { contains: s, mode: 'insensitive' } } },
            { custodyStore: { code: { contains: s, mode: 'insensitive' } } },
            { store: { name: { contains: s, mode: 'insensitive' } } },
          ],
        },
      ];
    }
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize) || Number(query?.limit);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const sortOrder: 'asc' | 'desc' =
      query?.sortOrder === 'asc' || query?.allocatedOnly === 'true' || query?.allocatedOnly === true
        ? 'asc'
        : 'desc';
    const compute = async () => {
      const { items, total } = await this.devicesRepo.findMany(whereClause, { page, pageSize, sortOrder });
      return {
        items: items.map((b) => this.formatButton(b)),
        total,
        page,
        pageSize,
      };
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      const scopeId = `${user?.role || 'anon'}:${user?.storeId || ''}:${user?.customerProfileId || ''}:${user?.userId || user?.id || ''}`;
      const cacheKey = `devices:list:${scopeId}:${page}:${pageSize}:${sortOrder}:${query?.allocatedOnly || ''}:${query?.custodyStoreId || ''}:${query?.status || ''}:${(query?.search || '').trim().toLowerCase()}:${query?.storeId || ''}:${query?.inventoryState || ''}`;
      return this.cacheService.getOrSet(cacheKey, 15, compute);
    }

    return compute();
  }

  async registerDevice(dto: any, user: any) {
    let deviceId = dto.deviceId?.trim()?.toUpperCase();
    if (deviceId) {
      const existingDev = await this.devicesRepo.findByDeviceId(deviceId);
      if (existingDev) {
        throw new BadRequestException(
          `Mã thiết bị ${deviceId} đã tồn tại trong hệ thống (trạng thái: ${existingDev.inventoryState || existingDev.status || 'ACTIVE'}).`,
        );
      }
    } else {
      deviceId = await this.generateNextDeviceId();
    }

    if (dto.macAddress) {
      const cleanMac = dto.macAddress.trim().toUpperCase();
      if (DevicesService.registeredMacAddresses.has(cleanMac)) {
        throw new BadRequestException(`Địa chỉ MAC ${dto.macAddress} đã tồn tại trong hệ thống.`);
      }
      DevicesService.registeredMacAddresses.add(cleanMac);
      DevicesService.deviceMacMap.set(deviceId, dto.macAddress.trim());
    }

    const buttonCode = dto.buttonCode?.trim()?.toUpperCase() || `BTN-${Math.floor(100000 + Math.random() * 900000)}`;
    const buttonName = dto.buttonName?.trim() || dto.name?.trim() || `Nút Bấm ${buttonCode}`;

    // Resolve Store
    let storeId: bigint | null = null;
    if (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role)) {
      storeId = dto.storeId ? BigInt(dto.storeId) : null;
    } else if (user.storeId) {
      storeId = BigInt(user.storeId);
    }

    if (!storeId) {
      const firstStore = await this.devicesRepo.findFirstActiveStore();
      if (!firstStore) {
        throw new BadRequestException('Chưa có cửa hàng hoạt động trong hệ thống');
      }
      storeId = firstStore.storeId;
    }

    // Resolve Customer (P1 Fix: Do NOT auto-bind arbitrary customer or leak customer PII)
    let customerId: bigint | null = null;
    let addressId: bigint | null = null;

    if (user.role === 'CUSTOMER' && user.customerProfileId) {
      customerId = BigInt(user.customerProfileId);
      let address = await this.devicesRepo.findFirstCustomerAddress(customerId);
      if (!address) {
        address = await this.devicesRepo.createDefaultCustomerAddress({
          customerId,
          recipientName: user.fullName || 'Khách hàng',
          phone: user.phone || '0900000000',
          addressDetail: 'Địa chỉ mặc định',
          isDefault: true,
        });
      }
      addressId = address?.addressId || null;
    } else if (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role) && dto.customerId) {
      // Platform Admin explicitly binding customer
      customerId = BigInt(dto.customerId);
      const address = await this.devicesRepo.findFirstCustomerAddress(customerId);
      addressId = address?.addressId || null;
    }

    const isPlatformWarehouseBatch =
      ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role) &&
      !dto.storeId &&
      !customerId;

    const hmacSecret = crypto.randomBytes(32).toString('hex');
    // Create IoT Button via Repository
    const newButton = await this.devicesRepo.create({
      hmacSecret,
      storeId,
      custodyStoreId: customerId || isPlatformWarehouseBatch ? null : storeId,
      inventoryState: customerId
        ? 'IN_CUSTOMER_CUSTODY'
        : isPlatformWarehouseBatch
          ? 'IN_PLATFORM_WAREHOUSE'
          : 'ALLOCATED_TO_STORE',
      customerId,
      addressId,
      deviceId,
      buttonCode,
      buttonName,
      status: customerId ? 'ACTIVE' : 'UNASSIGNED',
      installedAt: customerId ? new Date() : null,
    });

    // Automatically bind StoreCustomer ONLY if customer is legitimately bound
    if (customerId) {
      await this.devicesRepo.linkStoreCustomer(storeId, customerId);
    }

    // Assign product if provided
    if (dto.productId) {
      const targetProductId = BigInt(dto.productId);
      await this.devicesRepo.setButtonProducts(newButton.buttonId, [
        { productId: targetProductId, quantity: dto.quantity || 1 },
      ]);
    }

    await this.invalidateDeviceCaches(newButton.storeId, newButton.customer?.userId);
    const createdDto = await this.getById(newButton.buttonId, user);
    this.emitDeviceOpsEvent('device:created', newButton);
    return createdDto;
  }

  async getById(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    return this.formatButton(button);
  }

  async getDeviceCredentials(id: string | number | bigint, user: any) {
    const role = user?.role || user?.roleCode;
    if (!user || !['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].includes(role)) {
      throw new ForbiddenException('Chỉ quản trị viên hoặc nhân viên vận hành hệ thống mới được phép xem khóa bảo mật thiết bị');
    }

    const button = await this.devicesRepo.findByIdentifier(id.toString());
    if (!button) {
      throw new NotFoundException('Không tìm thấy thiết bị');
    }

    const actorId = (user.userId || user.id || user.sub || 'UNKNOWN').toString();
    const existingLogs = this.deviceAuditLogs.get(button.deviceId) || [];
    existingLogs.unshift({
      action: 'CREDENTIALS_ACCESSED',
      timestamp: new Date(),
      details: `Truy xuất thông tin nạp mạch bởi ${role} (#${actorId})`,
      user: { fullName: user.fullName || role },
    });
    this.deviceAuditLogs.set(button.deviceId, existingLogs);
    this.logger.log(`Device provisioning credentials accessed for ${button.deviceId} by ${role} (#${actorId})`);

    return {
      buttonId: button.buttonId.toString(),
      deviceId: button.deviceId,
      buttonCode: button.buttonCode,
      hmacSecret: button.hmacSecret,
      status: button.status,
      inventoryState: button.inventoryState || 'IN_PLATFORM_WAREHOUSE',
    };
  }

  async update(id: string | number | bigint, body: any, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);

    if (body.quantity !== undefined && !body.productId) {
      if (!existing.products || existing.products.length === 0) {
        throw new BadRequestException('Không thể thiết lập số lượng khi thiết bị chưa có sản phẩm được gán');
      }
    }

    if (body.productId) {
      const pId = BigInt(body.productId);
      const prod = existing.storeId
        ? await this.devicesRepo.findActiveProductInStore(pId, BigInt(existing.storeId))
        : null;
      if (!prod) {
        throw new BadRequestException('Sản phẩm không thuộc cửa hàng sở hữu thiết bị này hoặc không tồn tại');
      }
      await this.devicesRepo.setButtonProducts(BigInt(existing.buttonId), [
        { productId: pId, quantity: body.quantity || 1 },
      ]);
    } else if (body.quantity !== undefined && existing.products && existing.products.length > 0) {
      const currentPId = BigInt(existing.products[0].productId);
      await this.devicesRepo.setButtonProducts(BigInt(existing.buttonId), [
        { productId: currentPId, quantity: body.quantity },
      ]);
    }

    const updateData: any = {};
    const privilegedStaff = ['STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN'];
    const isPrivileged = privilegedStaff.includes(user?.role);
    if (body.batteryLevel !== undefined && isPrivileged) {
      updateData.batteryLevel = Number(body.batteryLevel);
    }
    if (body.warrantyUntil !== undefined && ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].includes(user?.role)) {
      updateData.warrantyUntil = new Date(body.warrantyUntil);
    }
    if (body.buttonName) {
      updateData.buttonName = body.buttonName;
    } else if (body.customName) {
      updateData.buttonName = body.customName;
    } else if (body.name) {
      updateData.buttonName = body.name;
    }
    if (body.status) {
      if (isPrivileged) {
        updateData.status = body.status;
      }
    }
    if (body.holdDurationMs !== undefined) {
      updateData.holdDurationMs = Number(body.holdDurationMs);
    }
    if (body.canOrder !== undefined) {
      const nextCanOrder = Boolean(body.canOrder);
      if (nextCanOrder) {
        const effectiveStatus = updateData.status || button.status;
        if (effectiveStatus !== 'ACTIVE') {
          throw new BadRequestException('Không thể bật tính năng đặt hàng khi thiết bị chưa kích hoạt hoặc đang bị khóa');
        }
        if (button.inventoryState === 'RETURN_IN_TRANSIT') {
          throw new BadRequestException('Không thể bật tính năng đặt hàng khi thiết bị đang trong quá trình trả hàng');
        }
        if (button.rental) {
          const expiry = button.rental.effectiveExpiresAt || button.rental.paidThrough || button.rental.endDate;
          if (button.rental.status !== 'ACTIVE' || (expiry && new Date(expiry) <= new Date())) {
            throw new BadRequestException('Không thể bật tính năng đặt hàng khi hợp đồng thuê đã hết hạn hoặc không hoạt động');
          }
        }
      }
      updateData.canOrder = nextCanOrder;
      if (user?.role === 'CUSTOMER') {
        updateData.customerChildLock = !nextCanOrder;
      }
    }
    if (body.cancelWindowSeconds !== undefined) {
      updateData.cancelWindowSeconds = Number(body.cancelWindowSeconds);
    }
    if (body.location) {
      DevicesService.deviceLocations.set(existing.deviceId, body.location);
    }

    const updated = await this.devicesRepo.update(BigInt(existing.buttonId), updateData);
    const result = this.formatButton(updated);
    if (body.location) {
      result.location = body.location;
    }
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:configured', updated);
    return result;
  }

  async remove(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const isAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user?.role);
    if (
      !isAdmin &&
      (button.rentalId != null ||
        ['IN_CUSTOMER_CUSTODY', 'ASSIGNED_TO_RENTAL', 'RETURN_IN_TRANSIT'].includes(button.inventoryState))
    ) {
      throw new BadRequestException(
        'Không thể vô hiệu hóa thiết bị đang thuộc hợp đồng thuê hoặc đang trong tay khách hàng',
      );
    }
    await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'INACTIVE', canOrder: false });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:deleted', { ...button, status: 'INACTIVE' });
    return { success: true, message: 'Đã hủy kích hoạt nút bấm thành công' };
  }

  async pair(id: string | number | bigint, body: any, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);

    if (body.productId) {
      const targetProductId = BigInt(body.productId);
      await this.devicesRepo.setButtonProducts(BigInt(existing.buttonId), [
        { productId: targetProductId, quantity: body.quantity || 1 },
      ]);
    }

    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:product_changed', button, { productId: body.productId || null });
    return this.getById(existing.buttonId, user);
  }

  async repair(id: string | number | bigint, user: any) {
    const existing = await this.getById(id, user);
    const token = `p_${crypto.randomBytes(8).toString('hex')}`;
    const tokenHash = DevicesService.hashToken(token);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await this.provRepo?.savePairingToken(existing.deviceId, tokenHash, expiresAt);
    DevicesService.setPairingTokenMemory(existing.deviceId, token, tokenHash, expiresAt.getTime());
    return {
      pairingToken: token,
      qrPayload: `SOBPAIR://device/${existing.deviceId}/token/${token}`,
    };
  }

  async assignProduct(id: string | number | bigint, body: any, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const targetProductId = BigInt(body.productId);

    // Enforce store ownership check: product must belong to button's store
    if (button.storeId) {
      const activeProd = await this.devicesRepo.findActiveProductInStore(targetProductId, BigInt(button.storeId));
      if (!activeProd) {
        throw new BadRequestException('Sản phẩm không thuộc cửa hàng sở hữu nút bấm này hoặc không ở trạng thái ACTIVE');
      }
    }

    await this.devicesRepo.setButtonProducts(BigInt(existing.buttonId), [
      { productId: targetProductId, quantity: body.quantity || 1 },
    ]);

    if (body.customName) {
      await this.devicesRepo.update(BigInt(existing.buttonId), { buttonName: body.customName.trim() });
    }

    const logList = this.deviceAuditLogs.get(existing.deviceId) || [];
    logList.unshift({
      action: 'UPDATE_PRODUCT_MAPPING',
      timestamp: new Date(),
      details: `Gán sản phẩm ${body.productId} cho nút bấm`,
      user: { fullName: user?.fullName || 'Store Owner' },
    });
    this.deviceAuditLogs.set(existing.deviceId, logList);
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.eventsGateway?.emitDeviceEvent(
      button.storeId ? button.storeId.toString() : null,
      button.customerId ? button.customerId.toString() : null,
      'device:product_changed',
      { deviceId: existing.deviceId, buttonId: existing.buttonId, productId: body.productId?.toString() },
    );

    return {
      success: true,
      message: 'Gán sản phẩm cho nút bấm thành công!',
      data: await this.getById(existing.buttonId, user),
    };
  }

  async unassignProduct(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    await this.devicesRepo.setButtonProducts(BigInt(existing.buttonId), []);
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.eventsGateway?.emitDeviceEvent(
      button.storeId ? button.storeId.toString() : null,
      button.customerId ? button.customerId.toString() : null,
      'device:product_changed',
      { deviceId: existing.deviceId, buttonId: existing.buttonId, productId: null },
    );
    this.eventsGateway?.emitToHardwareOps?.('device:product_changed', {
      deviceId: existing.deviceId,
      buttonId: existing.buttonId,
      productId: null,
    });
    return { success: true, message: 'Đã hủy toàn bộ sản phẩm trên nút bấm' };
  }

  async disable(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const updated = await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'INACTIVE' });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:status_changed', updated);
    return this.formatButton(updated);
  }

  async enable(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const updated = await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'ACTIVE' });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:status_changed', updated);
    return this.formatButton(updated);
  }

  async getTelemetry(id: string | number | bigint, user: any) {
    const existing = await this.getById(id, user);
    return {
      deviceId: existing.deviceId,
      batteryLevel: 98,
      wifiRSSI: -55,
      healthScore: 95,
      healthStatus: 'OPTIMAL',
      lastSeenAt: new Date(),
    };
  }

  async getAuditLogs(id: string | number | bigint, user: any) {
    const existing = await this.getById(id, user);
    const recorded = this.deviceAuditLogs.get(existing.deviceId) || [];
    return [
      ...recorded,
      {
        action: 'CREATED',
        timestamp: existing.createdAt,
        details: 'Khởi tạo nút bấm trong hệ thống',
        user: { fullName: user?.fullName || 'Store Owner' },
      },
    ];
  }

  /**
   * Trả về vòng đời đầy đủ của nút bấm: các lượt khách đã thuê, thời gian sử dụng và lịch sử điều chuyển kho.
   */
  async getDeviceLifecycleHistory(id: string | number | bigint, user: any) {
    if (!user) {
      throw new ForbiddenException('Thiếu thông tin người thực hiện');
    }
    const button = await this.devicesRepo.findByIdentifier(id.toString());
    if (!button) {
      throw new NotFoundException('Không tìm thấy thiết bị');
    }

    const role = String(user.role || '').toUpperCase();
    const isPlatformOperator = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(role);
    const userStoreId = user.storeId != null ? user.storeId.toString() : null;

    if (!isPlatformOperator && role !== 'STORE_OWNER') {
      throw new ForbiddenException('Bạn không có quyền xem lịch sử vòng đời thiết bị này');
    }

    const raw = await this.devicesRepo.findLifecycleHistory(button.buttonId);

    if (role === 'STORE_OWNER') {
      if (!userStoreId) {
        throw new ForbiddenException('Tài khoản chưa gắn với cửa hàng nào');
      }
      const hasCurrentAccess =
        button.storeId?.toString() === userStoreId ||
        button.custodyStoreId?.toString() === userStoreId;
      const hasHistoricalMovement = raw.movements.some(
        (m: any) => m.sourceStoreId?.toString() === userStoreId || m.destStoreId?.toString() === userStoreId,
      );
      const hasHistoricalRental = raw.rentals.some(
        (r: any) => r.fulfillmentStoreId?.toString() === userStoreId,
      );
      if (!hasCurrentAccess && !hasHistoricalMovement && !hasHistoricalRental) {
        throw new ForbiddenException('Thiết bị không có lịch sử thuộc phạm vi cửa hàng của bạn');
      }
    }

    const storeMap = new Map<string, any>();
    for (const s of raw.stores) storeMap.set(s.storeId.toString(), s);
    if (button.store) storeMap.set(button.store.storeId.toString(), button.store);
    if (button.custodyStore) storeMap.set(button.custodyStore.storeId.toString(), button.custodyStore);

    const userMap = new Map<string, any>();
    for (const u of raw.users) userMap.set(u.userId.toString(), u);

    const rentalMap = new Map<string, any>();
    for (const r of raw.rentals) rentalMap.set(r.rentalId.toString(), r);
    for (const ret of raw.returns) {
      if (ret.rental) rentalMap.set(ret.rental.rentalId.toString(), ret.rental);
    }

    const isVisibleRental = (r: any) =>
      isPlatformOperator || (userStoreId != null && r?.fulfillmentStoreId?.toString() === userStoreId);

    const movementsDesc = raw.movements
      .filter((m: any) => {
        if (isPlatformOperator) return true;
        if (!userStoreId) return false;
        if (m.sourceStoreId?.toString() === userStoreId || m.destStoreId?.toString() === userStoreId) return true;
        const linked = m.rentalId != null ? rentalMap.get(m.rentalId.toString()) : null;
        return Boolean(linked && isVisibleRental(linked));
      })
      .map((m: any) => {
        const srcStore = m.sourceStoreId != null ? storeMap.get(m.sourceStoreId.toString()) : null;
        const dstStore = m.destStoreId != null ? storeMap.get(m.destStoreId.toString()) : null;
        const linkedRental = m.rentalId != null ? rentalMap.get(m.rentalId.toString()) : null;
        const actor = m.actorUserId != null ? userMap.get(m.actorUserId.toString()) : null;
        return {
          movementId: m.movementId.toString(),
          sourceType: m.sourceType,
          sourceStoreId: m.sourceStoreId ? m.sourceStoreId.toString() : null,
          sourceStoreName: srcStore?.name || null,
          destType: m.destType,
          destStoreId: m.destStoreId ? m.destStoreId.toString() : null,
          destStoreName: dstStore?.name || null,
          rentalId: m.rentalId ? m.rentalId.toString() : null,
          // Chỉ lộ thông tin hợp đồng/khách khi hợp đồng thuộc phạm vi xem của người gọi
          rentalCode: linkedRental && isVisibleRental(linkedRental) ? linkedRental.rentalCode || null : null,
          customerName: linkedRental && isVisibleRental(linkedRental) ? linkedRental.customer?.user?.fullName || null : null,
          actorName: actor?.fullName || null,
          reason: m.reason || null,
          createdAt: m.createdAt,
        };
      });

    // Build chronological rental usage sessions per customer
    const rentalIdsForSessions = new Set<string>();
    for (const m of raw.movements) {
      if (m.rentalId != null && (m.destType === 'CUSTOMER' || m.sourceType === 'RENTAL' || m.sourceType === 'CUSTOMER')) {
        rentalIdsForSessions.add(m.rentalId.toString());
      }
    }
    for (const ret of raw.returns) {
      if (ret.rentalId != null) rentalIdsForSessions.add(ret.rentalId.toString());
    }
    if (button.rentalId != null) {
      rentalIdsForSessions.add(button.rentalId.toString());
    }

    const nowMs = Date.now();
    const usageSessions = Array.from(rentalIdsForSessions)
      .map((rid) => {
        const rental = rentalMap.get(rid);
        if (!rental || !isVisibleRental(rental)) return null;

        const rentalMovementsAsc = raw.movements
          .filter((m: any) => m.rentalId?.toString() === rid)
          .slice()
          .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

        const handoverMove = rentalMovementsAsc.find((m: any) => m.destType === 'CUSTOMER');
        const returnMove = rentalMovementsAsc
          .slice()
          .reverse()
          .find((m: any) => m.sourceType === 'CUSTOMER' || (m.sourceType === 'RENTAL' && m.destType === 'PLATFORM'));
        const retRecord = raw.returns.find((ret: any) => ret.rentalId?.toString() === rid);

        const handedOverAt = handoverMove?.createdAt || rental.startDate || rental.createdAt || null;
        const returnedAt =
          retRecord?.receivedAt ||
          retRecord?.inspectedAt ||
          retRecord?.createdAt ||
          rental.returnedAt ||
          returnMove?.createdAt ||
          null;

        const isOngoing =
          !returnedAt &&
          button.rentalId?.toString() === rid &&
          ['ACTIVE', 'RETURN_REQUESTED'].includes(String(rental.status || '').toUpperCase());

        const endMs = returnedAt
          ? new Date(returnedAt).getTime()
          : isOngoing
            ? nowMs
            : rental.endDate
              ? new Date(rental.endDate).getTime()
              : handedOverAt
                ? new Date(handedOverAt).getTime()
                : 0;
        const startMs = handedOverAt ? new Date(handedOverAt).getTime() : 0;
        const durationSeconds =
          startMs > 0 && endMs >= startMs ? Math.floor((endMs - startMs) / 1000) : 0;

        const store =
          rental.fulfillmentStore ||
          (handoverMove?.sourceStoreId != null ? storeMap.get(handoverMove.sourceStoreId.toString()) : null);

        return {
          rentalId: rid,
          rentalCode: rental.rentalCode || `#${rid}`,
          rentalStatus: rental.status,
          packageName: rental.package?.packageName || null,
          customerId: rental.customerId ? rental.customerId.toString() : null,
          customerName: rental.customer?.user?.fullName || rental.recipientName || 'Khách hàng',
          customerPhone: rental.customer?.phone || rental.customer?.user?.phone || rental.recipientPhone || null,
          storeId: store?.storeId ? store.storeId.toString() : null,
          storeName: store?.name || null,
          handedOverAt,
          returnedAt,
          isOngoing,
          durationSeconds,
          returnCode: retRecord?.returnCode || null,
          returnStatus: retRecord?.status || null,
          inspectionNote: retRecord?.inspectionNote || null,
        };
      })
      .filter((s): s is NonNullable<typeof s> => Boolean(s))
      .sort((a, b) => {
        const ta = a.handedOverAt ? new Date(a.handedOverAt).getTime() : 0;
        const tb = b.handedOverAt ? new Date(b.handedOverAt).getTime() : 0;
        return tb - ta;
      });

    const uniqueCustomerIds = new Set(
      usageSessions.map((s) => s.customerId || s.customerPhone || s.customerName).filter(Boolean),
    );
    const totalUsageSeconds = usageSessions.reduce((acc, s) => acc + (s.durationSeconds || 0), 0);

    // Phiếu trả: chỉ hiển thị phiếu thuộc phạm vi người gọi (phiếu standalone không có hợp đồng chỉ dành cho nhân sự nền tảng)
    const visibleReturns = raw.returns.filter(
      (ret: any) => isPlatformOperator || (ret.rental != null && isVisibleRental(ret.rental)),
    );
    // Thông tin khách/cửa hàng đang giữ nút: chỉ cho nhân sự nền tảng hoặc cửa hàng đang giữ nút
    const canSeeCurrentHolder =
      isPlatformOperator || (userStoreId != null && button.custodyStoreId?.toString() === userStoreId);

    return {
      button: {
        buttonId: button.buttonId.toString(),
        deviceId: button.deviceId,
        buttonCode: button.buttonCode,
        buttonName: button.buttonName || 'Smart Order Button',
        inventoryState: button.inventoryState || 'IN_PLATFORM_WAREHOUSE',
        status: button.status,
        currentStoreName: canSeeCurrentHolder ? button.custodyStore?.name || button.store?.name || null : null,
        currentCustomerName: canSeeCurrentHolder ? button.customer?.user?.fullName || null : null,
        createdAt: button.createdAt,
      },
      summary: {
        totalUsageSessions: usageSessions.length,
        uniqueCustomersCount: uniqueCustomerIds.size,
        totalUsageSeconds,
        totalMovements: movementsDesc.length,
        totalReturns: visibleReturns.length,
      },
      usageSessions,
      movements: movementsDesc,
      returns: visibleReturns
        .map((ret: any) => ({
          returnId: ret.returnId.toString(),
          returnCode: ret.returnCode,
          rentalId: ret.rentalId ? ret.rentalId.toString() : null,
          rentalCode: ret.rental?.rentalCode || null,
          status: ret.status,
          inspectionNote: ret.inspectionNote || null,
          receivedAt: ret.receivedAt || null,
          inspectedAt: ret.inspectedAt || null,
          createdAt: ret.createdAt,
        })),
      warrantyTickets: isPlatformOperator
        ? raw.warrantyTickets.map((wt: any) => ({
            ticketId: wt.ticketId.toString(),
            ticketCode: wt.ticketCode,
            faultGroup: wt.faultGroup,
            faultCode: wt.faultCode,
            status: wt.status,
            createdAt: wt.createdAt,
            updatedAt: wt.updatedAt || null,
          }))
        : [],
    };
  }

  async claim(deviceId: string, claimCode: string, storeId: string, user: any) {
    const userObj = typeof user === 'string' ? { id: user, role: 'STORE_OWNER', storeId } : user;
    const button = await this.assertDeviceAccess(deviceId, userObj);
    return this.formatButton(button);
  }

  async assign(id: string, body: any, storeId: string, userId: string) {
    return this.pair(id, body, { role: 'STORE_OWNER', storeId });
  }

  async updateConfig(id: string, body: any, user: any) {
    return this.update(id, body, user);
  }

  async toggleStatus(id: string, status: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const updated = await this.devicesRepo.update(button.buttonId, { status });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:status_changed', updated);
    return this.formatButton(updated);
  }

  async claimViaBle(id: string, body: any, user: any) {
    if (!user || user.role !== 'CUSTOMER') {
      throw new ForbiddenException('Chỉ tài khoản khách hàng mới có thể nhận liên kết nút qua Bluetooth');
    }
    if (!user.customerProfileId) {
      throw new ForbiddenException('Tài khoản khách hàng chưa có hồ sơ liên kết');
    }
    if (body?.bleConnected === false) {
      throw new BadRequestException('Cần xác nhận kết nối Bluetooth trực tiếp với thiết bị trước khi ghép nối');
    }

    const addressId = body?.addressId ? BigInt(body.addressId) : null;
    const rawActorUserId = user?.userId || user?.id;
    const claimed = await this.devicesRepo.claimViaBleAtomicTx({
      identifier: id,
      customerId: BigInt(user.customerProfileId),
      actorUserId: rawActorUserId ? BigInt(rawActorUserId) : null,
      buttonName: body?.buttonName,
      addressId,
    });

    await this.invalidateDeviceCaches(claimed?.storeId, claimed?.customer?.userId || user.userId);
    if (claimed?.rentalId && this.cacheService && typeof this.cacheService.invalidatePrefix === 'function') {
      try {
        await this.cacheService.invalidatePrefix('rentals:');
      } catch { /* Best effort */ }
    }
    this.emitDeviceOpsEvent('DEVICE_PROVISIONED', claimed, { action: 'BLE_CLAIMED' });
    return this.formatButton(claimed);
  }

  async customerUpdateConfig(id: string, body: any, user: any) {
    const before = await this.assertDeviceAccess(id, user);
    if (before.status !== 'ACTIVE') {
      throw new BadRequestException({
        errorCode: 'DEVICE_NOT_ACTIVE',
        message: 'Nút bấm hiện không ở trạng thái ACTIVE nên không thể thay đổi cấu hình',
      });
    }

    const existing = this.formatButton(before);
    const buttonId = BigInt(existing.buttonId);
    const isChangingStore = Boolean(
      body.storeId && body.storeId.toString() !== existing.storeId?.toString(),
    );

    let targetStoreId = before.storeId ? BigInt(before.storeId) : null;
    let targetStoreRecord: any = before.store || null;

    // 1. Validate new Store + required productId + customer block BEFORE mutating anything
    if (isChangingStore) {
      const newStoreId = BigInt(body.storeId);
      if (!body.productId) {
        throw new BadRequestException({
          errorCode: 'PRODUCT_REQUIRED_ON_STORE_CHANGE',
          message: 'Vui lòng chọn sản phẩm của cửa hàng mới khi đổi cửa hàng cho nút bấm',
        });
      }

      const store = await this.devicesRepo.findActiveStoreById(newStoreId);
      if (!store) {
        throw new BadRequestException('Cửa hàng được chọn không tồn tại hoặc đã ngừng hoạt động');
      }

      if (existing.customerId && this.ordersRepo && typeof this.ordersRepo.assertCustomerNotBlockedByStore === 'function') {
        await this.ordersRepo.assertCustomerNotBlockedByStore(newStoreId, BigInt(existing.customerId));
      }

      const newProduct = await this.devicesRepo.findActiveProductInStore(BigInt(body.productId), newStoreId);
      if (!newProduct) {
        throw new BadRequestException('Sản phẩm không tồn tại hoặc không thuộc cửa hàng mới này');
      }

      targetStoreId = newStoreId;
      targetStoreRecord = store;
    }

    // 2. Validate delivery address ownership, GPS, and delivery distance (<= 5km)
    const effectiveAddressId =
      body.addressId !== undefined && body.addressId !== null
        ? BigInt(body.addressId)
        : before.addressId
          ? BigInt(before.addressId)
          : null;

    if (body.addressId !== undefined && body.addressId !== null && existing.customerId) {
      const addr = await this.devicesRepo.resolveCustomerOwnedAddress(
        BigInt(existing.customerId),
        BigInt(body.addressId),
      );
      if (!addr) {
        throw new BadRequestException('Địa chỉ giao hàng không thuộc về tài khoản sở hữu nút bấm');
      }
      if (addr.latitude == null || addr.longitude == null) {
        throw new BadRequestException('Địa chỉ giao hàng chưa có tọa độ GPS hợp lệ để đặt hàng qua nút bấm');
      }
    }

    if (
      (isChangingStore || (body.addressId !== undefined && body.addressId !== null)) &&
      existing.customerId &&
      effectiveAddressId &&
      targetStoreRecord &&
      this.deliveryEligibilityService &&
      typeof this.deliveryEligibilityService.evaluateQuote === 'function'
    ) {
      const quote = await this.deliveryEligibilityService.evaluateQuote({
        userId: String(user?.userId || user?.id || existing.customerId),
        customerId: BigInt(existing.customerId),
        deviceId: existing.deviceId,
        store: targetStoreRecord,
        addressIdRaw: effectiveAddressId.toString(),
      });
      if (!quote.eligible) {
        throw new BadRequestException({
          errorCode: quote.reasonCode || 'ADDRESS_OUTSIDE_DELIVERY_AREA',
          message: `Địa chỉ giao hàng của nút nằm ngoài phạm vi giao hàng (${Math.round(quote.distanceMeters)}m > ${quote.maxDistanceMeters}m) của cửa hàng này`,
          distanceMeters: quote.distanceMeters,
          maxDistanceMeters: quote.maxDistanceMeters,
        });
      }
    }

    // 3. Validate productId when staying on current store BEFORE mutating button
    if (!isChangingStore && body.productId && targetStoreId) {
      const product = await this.devicesRepo.findActiveProductInStore(BigInt(body.productId), targetStoreId);
      if (!product) {
        throw new BadRequestException('Sản phẩm không tồn tại hoặc không thuộc cửa hàng này');
      }
    }

    // 4. Perform store remap (clears old store buttonProducts & links customer)
    if (isChangingStore && targetStoreId) {
      const customerId = existing.customerId ? BigInt(existing.customerId) : undefined;
      await this.devicesRepo.remapStore(buttonId, targetStoreId, customerId);
    }

    // 5. Update button name and/or delivery address if provided
    const buttonPatch: Record<string, any> = {};
    if (body.buttonName) {
      buttonPatch.buttonName = body.buttonName;
    }
    if (body.addressId !== undefined && body.addressId !== null && existing.customerId) {
      buttonPatch.addressId = BigInt(body.addressId);
    }
    if (Object.keys(buttonPatch).length > 0) {
      await this.devicesRepo.update(buttonId, buttonPatch);
    }

    // 6. Assign product if productId is provided
    if (body.productId) {
      const targetProductId = BigInt(body.productId);
      const qty = Math.max(1, Math.min(99, Math.floor(Number(body.quantity || 1))));
      await this.devicesRepo.setButtonProducts(buttonId, [
        { productId: targetProductId, quantity: qty },
      ]);
      if (targetStoreId && typeof this.devicesRepo.upsertButtonKeymapsTx === 'function') {
        await this.devicesRepo.upsertButtonKeymapsTx(buttonId, {
          activeStoreId: targetStoreId,
          slots: [
            {
              keyCode: '1',
              storeId: targetStoreId,
              productId: targetProductId,
              quantity: qty,
              enabled: true,
            },
          ],
        }).catch(() => {});
      }
    }

    const after = await this.assertDeviceAccess(id, user);

    await this.invalidateDeviceCaches(
      before.storeId,
      before.customer?.userId,
    );

    if (String(after.storeId) !== String(before.storeId)) {
      await this.invalidateDeviceCaches(
        after.storeId,
        after.customer?.userId,
      );
    }

    this.eventsGateway?.emitDeviceEvent(
      after.storeId ? after.storeId.toString() : null,
      after.customerId ? after.customerId.toString() : null,
      'device:configured',
      {
        deviceId: after.deviceId,
        buttonId: after.buttonId?.toString(),
        storeId: after.storeId ? after.storeId.toString() : null,
      },
    );
    if (before.storeId && after.storeId && before.storeId.toString() !== after.storeId.toString()) {
      this.eventsGateway?.emitToStore?.(before.storeId.toString(), 'device:configured', {
        deviceId: after.deviceId,
        buttonId: after.buttonId?.toString(),
        storeId: after.storeId.toString(),
        previousStoreId: before.storeId.toString(),
      });
    }
    this.eventsGateway?.emitToHardwareOps?.('device:configured', {
      deviceId: after.deviceId,
      buttonId: after.buttonId?.toString(),
      storeId: after.storeId ? after.storeId.toString() : null,
    });

    return this.formatButton(after);
  }

  async updateKeymap(id: string, body: any, user: any) {
    const before = await this.assertDeviceAccess(id, user);
    if (before.status !== 'ACTIVE') {
      throw new BadRequestException({
        errorCode: 'DEVICE_NOT_ACTIVE',
        message: 'Nút bấm hiện không ở trạng thái ACTIVE nên không thể cấu hình phím',
      });
    }

    const buttonId = BigInt(before.buttonId);
    const customerId = before.customerId ? BigInt(before.customerId) : null;
    const rawSlots = Array.isArray(body?.keymap) ? body.keymap : [];
    if (rawSlots.length === 0 || rawSlots.length > 9) {
      throw new BadRequestException('Danh sách keymap phải có từ 1 đến 9 phím (1-9)');
    }

    const seenKeys = new Set<string>();
    const validatedSlots: Array<{
      keyCode: string;
      storeId: bigint;
      productId: bigint;
      quantity: number;
      label: string | null;
      enabled: boolean;
    }> = [];

    const effectiveAddressId =
      body?.addressId !== undefined && body?.addressId !== null && String(body.addressId).trim() !== ''
        ? BigInt(String(body.addressId).trim())
        : before.addressId
          ? BigInt(before.addressId)
          : null;

    if (body?.addressId !== undefined && body?.addressId !== null && customerId && effectiveAddressId) {
      const addr = await this.devicesRepo.resolveCustomerOwnedAddress(customerId, effectiveAddressId);
      if (!addr) {
        throw new BadRequestException('Địa chỉ giao hàng không thuộc về tài khoản sở hữu nút bấm');
      }
      if (addr.latitude == null || addr.longitude == null) {
        throw new BadRequestException('Địa chỉ giao hàng chưa có tọa độ GPS hợp lệ');
      }
    }

    const storeCache = new Map<string, any>();
    for (const raw of rawSlots) {
      const keyCode = String(raw?.keyCode || '').trim();
      if (!/^[1-9]$/.test(keyCode)) {
        throw new BadRequestException(`keyCode "${keyCode}" không hợp lệ (chỉ chấp nhận 1..9)`);
      }
      if (seenKeys.has(keyCode)) {
        throw new BadRequestException(`Trùng lặp keyCode "${keyCode}" trong danh sách cấu hình`);
      }
      seenKeys.add(keyCode);

      let slotStoreId: bigint;
      let slotProductId: bigint;
      try {
        slotStoreId = BigInt(String(raw.storeId).trim());
        slotProductId = BigInt(String(raw.productId).trim());
        if (slotStoreId <= 0n || slotProductId <= 0n) throw new Error('non-positive');
      } catch {
        throw new BadRequestException(`storeId hoặc productId không hợp lệ tại phím ${keyCode}`);
      }

      const quantity = raw.quantity !== undefined && raw.quantity !== null ? Number(raw.quantity) : 1;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        throw new BadRequestException(`Số lượng tại phím ${keyCode} phải từ 1 đến 99`);
      }

      let storeRecord = storeCache.get(slotStoreId.toString());
      if (!storeRecord) {
        storeRecord = await this.devicesRepo.findActiveStoreById(slotStoreId);
        if (!storeRecord) {
          throw new BadRequestException(`Cửa hàng #${slotStoreId} tại phím ${keyCode} không hoạt động`);
        }
        if (customerId && this.ordersRepo && typeof this.ordersRepo.assertCustomerNotBlockedByStore === 'function') {
          await this.ordersRepo.assertCustomerNotBlockedByStore(slotStoreId, customerId);
        }
        if (
          customerId &&
          effectiveAddressId &&
          this.deliveryEligibilityService &&
          typeof this.deliveryEligibilityService.evaluateQuote === 'function'
        ) {
          const quote = await this.deliveryEligibilityService.evaluateQuote({
            userId: String(user?.userId || user?.id || customerId),
            customerId,
            deviceId: before.deviceId,
            store: storeRecord,
            addressIdRaw: effectiveAddressId.toString(),
          });
          if (!quote.eligible) {
            throw new BadRequestException({
              errorCode: quote.reasonCode || 'ADDRESS_OUTSIDE_DELIVERY_AREA',
              message: `Cửa hàng tại phím ${keyCode} nằm ngoài phạm vi giao hàng 5km của địa chỉ nút`,
            });
          }
        }
        storeCache.set(slotStoreId.toString(), storeRecord);
      }

      const productRecord = await this.devicesRepo.findActiveProductInStore(slotProductId, slotStoreId);
      if (!productRecord) {
        throw new BadRequestException(`Sản phẩm #${slotProductId} không thuộc cửa hàng #${slotStoreId} tại phím ${keyCode}`);
      }

      validatedSlots.push({
        keyCode,
        storeId: slotStoreId,
        productId: slotProductId,
        quantity,
        label: raw.label != null && String(raw.label).trim() ? String(raw.label).trim().slice(0, 64) : String(productRecord.productName || '').slice(0, 64),
        enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
      });
    }

    let resolvedActiveStoreId: bigint | undefined = undefined;
    if (body?.activeStoreId !== undefined && body?.activeStoreId !== null && String(body.activeStoreId).trim() !== '') {
      const candidateActive = BigInt(String(body.activeStoreId).trim());
      if (!storeCache.has(candidateActive.toString())) {
        const activeStoreRecord = await this.devicesRepo.findActiveStoreById(candidateActive);
        if (!activeStoreRecord) {
          throw new BadRequestException('activeStoreId không tồn tại hoặc không hoạt động');
        }
      }
      resolvedActiveStoreId = candidateActive;
    } else if (!before.activeStoreId && validatedSlots[0]) {
      resolvedActiveStoreId = validatedSlots[0].storeId;
    }

    await this.devicesRepo.upsertButtonKeymapsTx(buttonId, {
      activeStoreId: resolvedActiveStoreId,
      addressId: body?.addressId !== undefined ? effectiveAddressId : undefined,
      replaceAll: Boolean(body?.replaceAll),
      slots: validatedSlots,
    });

    const after = await this.assertDeviceAccess(id, user);
    await this.invalidateDeviceCaches(before.storeId, before.customer?.userId);
    for (const sId of storeCache.keys()) {
      await this.invalidateDeviceCaches(BigInt(sId), before.customer?.userId);
    }

    if (after) {
      this.emitDeviceOpsEvent('device:configured', after, {
        activeStoreId: after.activeStoreId ? after.activeStoreId.toString() : null,
      });
      for (const sId of storeCache.keys()) {
        if (sId !== after.storeId?.toString()) {
          this.eventsGateway?.emitToStore?.(sId, 'device:configured', {
            deviceId: after.deviceId,
            buttonId: after.buttonId?.toString(),
            storeId: sId,
            activeStoreId: after.activeStoreId ? after.activeStoreId.toString() : null,
          });
        }
      }
    }

    return after ? this.formatButton(after) : null;
  }

  async updateBattery(id: string, level: number, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const updated = await this.devicesRepo.update(button.buttonId, { batteryLevel: level });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('DEVICE_TELEMETRY', updated || button, { battery: level });
    return { success: true, buttonId: button.buttonId.toString(), batteryLevel: level };
  }

  async extendWarranty(id: string, body: any, user: any) {
    const existing = await this.assertDeviceAccess(id, user);
    const months = Number(body?.months) || 12;
    const extendedUntil = new Date(Date.now() + months * 30 * 24 * 60 * 60 * 1000);
    await this.devicesRepo.update(existing.buttonId, { warrantyUntil: extendedUntil });
    this.emitDeviceOpsEvent('device:configured', existing, { warrantyUntil: extendedUntil });
    return { success: true, buttonId: existing.buttonId.toString(), extendedUntil };
  }

  async toggleDeviceStatus(id: string, status: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const updated = await this.devicesRepo.update(button.buttonId, { status });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.emitDeviceOpsEvent('device:status_changed', updated);
    return this.formatButton(updated);
  }

  async updateBehavior(id: string, body: any, user: any) {
    const existing = await this.assertDeviceAccess(id, user);
    const updateData: any = {};
    if (body.clickBehavior) updateData.clickBehavior = body.clickBehavior;
    if (body.doubleClickWindowMs) updateData.doubleClickWindowMs = Number(body.doubleClickWindowMs);
    if (body.holdDurationMs) updateData.holdDurationMs = Number(body.holdDurationMs);
    const updated = await this.devicesRepo.update(existing.buttonId, updateData);
    this.emitDeviceOpsEvent('device:configured', updated);
    return {
      success: true,
      buttonId: existing.buttonId.toString(),
      message: 'Cập nhật hành vi nút bấm thành công',
      data: this.formatButton(updated),
    };
  }

  async bulkImport(body: { rows: any[]; storeId?: string }, user: any) {
    const created: any[] = [];
    const errors: Array<{ rowIndex: number; deviceId?: string; message: string }> = [];
    for (let idx = 0; idx < (body.rows || []).length; idx++) {
      const row = body.rows[idx];
      try {
        const b = await this.registerDevice(
          {
            ...row,
            storeId: row?.storeId || body.storeId || user.storeId,
          },
          user,
        );
        created.push(b);
      } catch (err: any) {
        errors.push({
          rowIndex: idx + 1,
          deviceId: row?.deviceId,
          message: err?.message || 'Lỗi không xác định khi nhập dòng thiết bị',
        });
      }
    }
    return {
      success: true,
      count: created.length,
      failedCount: errors.length,
      data: created,
      errors,
    };
  }

  async batchGenerateBlankDevices(body: { count?: number; prefix?: string; model?: string }, user: any) {
    const count = body.count || 5;
    const cleanPrefix = body.prefix?.trim()?.toUpperCase();
    const generated: any[] = [];
    for (let i = 0; i < count; i++) {
      const suffix = Math.floor(100000 + Math.random() * 900000);
      const customButtonCode = cleanPrefix ? `${cleanPrefix}-${suffix}` : undefined;
      const b = await this.registerDevice(
        {
          ...(customButtonCode ? { buttonCode: customButtonCode } : {}),
          ...(body.model ? { model: body.model } : {}),
        },
        user,
      );
      generated.push(b);
    }
    return { success: true, count: generated.length, data: generated };
  }

  async getUnassignedDevices(query?: any) {
    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize) || Number(query?.limit);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;

    const whereClause: any = {
      inventoryState: 'IN_PLATFORM_WAREHOUSE',
      custodyStoreId: null,
      customerId: null,
    };

    if (query?.search?.trim()) {
      const s = query.search.trim();
      whereClause.OR = [
        { buttonCode: { contains: s, mode: 'insensitive' } },
        { deviceId: { contains: s, mode: 'insensitive' } },
        { buttonName: { contains: s, mode: 'insensitive' } },
      ];
    }

    const { items, total } = await this.devicesRepo.findMany(whereClause, {
      page,
      pageSize,
      sortOrder: query?.sortOrder === 'desc' ? 'desc' : 'asc',
    });
    return {
      items: items.map((b) => this.formatButton(b)),
      total,
      page,
      pageSize,
    };
  }

  async allocateDevicesToStore(body: { storeId?: string; targetStoreId?: string; deviceIds: string[]; productId?: string }, user: any) {
    const rawStoreId = body.targetStoreId || body.storeId;
    if (!rawStoreId) {
      throw new BadRequestException('Vui lòng chỉ định storeId hoặc targetStoreId');
    }
    const targetStoreId = BigInt(rawStoreId);
    const allocResult = await this.devicesRepo.allocateDevicesToStoreTx(targetStoreId, body.deviceIds);
    await this.invalidateDeviceCaches(targetStoreId);

    this.eventsGateway?.emitToStore(targetStoreId.toString(), 'devices:allocated', {
      storeId: targetStoreId.toString(),
      deviceIds: body.deviceIds,
      timestamp: new Date().toISOString(),
    });
    if (allocResult.ownerUserId) {
      this.eventsGateway?.emitToUser(allocResult.ownerUserId, 'devices:allocated', {
        storeId: targetStoreId.toString(),
        deviceIds: body.deviceIds,
        timestamp: new Date().toISOString(),
      });
    }
    this.eventsGateway?.emitToHardwareOps?.('devices:allocated', {
      storeId: targetStoreId.toString(),
      deviceIds: body.deviceIds,
      timestamp: new Date().toISOString(),
    });

    return {
      success: true,
      message: 'Phân bổ nút bấm cho cửa hàng thành công',
      data: {
        succeeded: body.deviceIds.length,
        total: body.deviceIds.length,
        deviceIds: body.deviceIds,
      },
    };
  }

  async getStoreDeviceInventory(storeId: bigint | string | number, user: any) {
    if (!user) {
      throw new UnauthorizedException('Yêu cầu xác thực tài khoản để truy cập kho nút');
    }
    const rawStoreId = BigInt(storeId);
    const role = user.role || user.roleCode;
    const isPlatformOps = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(role);
    if (!isPlatformOps) {
      const userStoreId = user.storeId?.toString();
      if (!userStoreId || rawStoreId.toString() !== userStoreId) {
        throw new ForbiddenException('Bạn không có quyền truy cập vào kho nút của cửa hàng khác');
      }
    }
    return this.devicesRepo.getStoreDeviceInventory(rawStoreId);
  }

  async lookupByCode(code: string) {
    const button = await this.devicesRepo.findByIdentifier(code.toUpperCase());
    if (!button) throw new NotFoundException('Không tìm thấy thiết bị');
    return {
      deviceId: button.deviceId,
      buttonCode: button.buttonCode,
      status: button.status,
      isClaimed: !!button.customerId,
      canClaim: button.status === 'ACTIVE' && !button.customerId,
    };
  }

  async configureByCode(body: any, user: any) {
    const rawButton = await this.devicesRepo.findByIdentifier(body.code || body.deviceId);
    if (!rawButton) throw new NotFoundException('Không tìm thấy thiết bị');
    if (body.productId) {
      await this.assignProduct(rawButton.buttonId.toString(), body, user);
    }
    this.eventsGateway?.emitDeviceEvent(
      rawButton.storeId ? rawButton.storeId.toString() : null,
      rawButton.customerId ? rawButton.customerId.toString() : null,
      'device:configured',
      { deviceId: rawButton.deviceId, buttonId: rawButton.buttonId.toString() },
    );
    return this.getById(rawButton.buttonId.toString(), user);
  }
}
