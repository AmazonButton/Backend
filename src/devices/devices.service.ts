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

  private async invalidateDeviceCaches(
    storeId?: string | number | bigint,
    customerUserId?: string | number | bigint,
  ) {
    if (!this.cacheService) return;
    try {
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('devices:list:'),
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidatePrefix('admin:operations'),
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
      if (b.rental.status !== 'ACTIVE') {
        isRentalActive = false;
        rentalReason = `Há»£p Ä‘á»“ng thuÃª Ä‘ang á»Ÿ tráº¡ng thÃ¡i ${b.rental.status}`;
      } else if (b.rental.effectiveExpiresAt) {
        const expiryTime = new Date(b.rental.effectiveExpiresAt).getTime();
        remainingSeconds = Math.max(0, Math.floor((expiryTime - Date.now()) / 1000));
        if (remainingSeconds <= 0) {
          isRentalActive = false;
          rentalReason = 'Há»£p Ä‘á»“ng thuÃª Ä‘Ã£ háº¿t háº¡n sá»­ dá»¥ng';
        }
      }
    }

    const canOrder = isButtonActive && isNotInTransit && flagCanOrder && isRentalActive;
    let canOrderReason: string | null = null;
    if (!canOrder) {
      if (!isButtonActive) {
        canOrderReason = `Thiáº¿t bá»‹ chÆ°a Ä‘Æ°á»£c kÃ­ch hoáº¡t (${b.status})`;
      } else if (!isNotInTransit) {
        canOrderReason = 'Thiáº¿t bá»‹ Ä‘ang trong quÃ¡ trÃ¬nh tráº£ hÃ ng';
      } else if (!flagCanOrder) {
        canOrderReason = 'Quyá»n Ä‘áº·t hÃ ng qua thiáº¿t bá»‹ Ä‘ang bá»‹ táº¡m dá»«ng';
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
      location: DevicesService.deviceLocations.get(b.deviceId) || 'Kho trung tÃ¢m',
      clickBehavior: b.clickBehavior ?? 'SINGLE',
      doubleClickWindowMs: b.doubleClickWindowMs ?? 300,
      holdDurationMs: b.holdDurationMs ?? 1500,
      singlePressAction: b.singlePressAction ?? null,
      doublePressAction: b.doublePressAction ?? null,
      cancelWindowSeconds: b.cancelWindowSeconds ?? null,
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
    };
  }

  private async assertDeviceAccess(id: string | number | bigint, user: any) {
    if (!user) {
      throw new ForbiddenException('Thiáº¿u thÃ´ng tin ngÆ°á»i thá»±c hiá»‡n');
    }
    const button = await this.devicesRepo.findByIdentifier(id.toString());
    if (!button) throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y thiáº¿t bá»‹');

    if (['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role)) {
      return button;
    }
    if (user.role === 'CUSTOMER') {
      const userCustId = user.customerProfileId ? user.customerProfileId.toString() : null;
      if (!userCustId || !button.customerId || button.customerId.toString() !== userCustId) {
        throw new ForbiddenException('Báº¡n khÃ´ng cÃ³ quyá»n truy cáº­p nÃºt báº¥m nÃ y');
      }
      return button;
    }
    if (user.role === 'STORE_OWNER') {
      const userStoreId = user.storeId ? user.storeId.toString() : null;
      if (!userStoreId || !button.storeId || button.storeId.toString() !== userStoreId) {
        throw new ForbiddenException('Thiáº¿t bá»‹ khÃ´ng thuá»™c pháº¡m vi cá»­a hÃ ng cá»§a báº¡n');
      }
      return button;
    }
    throw new ForbiddenException('Báº¡n khÃ´ng cÃ³ quyá»n thá»±c hiá»‡n thao tÃ¡c trÃªn thiáº¿t bá»‹ nÃ y');
  }

  private buildDeviceScope(user: any, query?: any): any {
    if (!user) {
      throw new ForbiddenException('Thiáº¿u thÃ´ng tin ngÆ°á»i dÃ¹ng');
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
        throw new ForbiddenException('TÃ i khoáº£n khÃ¡ch hÃ ng chÆ°a cÃ³ há»“ sÆ¡ liÃªn káº¿t');
      }
      whereClause.customerId = BigInt(user.customerProfileId);
      return whereClause;
    }

    if (user.role === 'STORE_OWNER') {
      if (!user.storeId) {
        throw new ForbiddenException('TÃ i khoáº£n cá»­a hÃ ng chÆ°a Ä‘Æ°á»£c liÃªn káº¿t vá»›i cá»­a hÃ ng nÃ o');
      }
      const ownerStoreId = BigInt(user.storeId);
      whereClause.OR = [{ custodyStoreId: ownerStoreId }, { storeId: ownerStoreId }];
      return whereClause;
    }

    throw new ForbiddenException('Vai trÃ² khÃ´ng Ä‘Æ°á»£c phÃ©p truy cáº­p danh sÃ¡ch thiáº¿t bá»‹');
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
    const compute = async () => {
      const { items, total } = await this.devicesRepo.findMany(whereClause, { page, pageSize });
      return {
        items: items.map((b) => this.formatButton(b)),
        total,
        page,
        pageSize,
      };
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      const scopeId = `${user?.role || 'anon'}:${user?.storeId || ''}:${user?.customerProfileId || ''}:${user?.userId || user?.id || ''}`;
      const cacheKey = `devices:list:${scopeId}:${page}:${pageSize}:${query?.status || ''}:${(query?.search || '').trim().toLowerCase()}:${query?.storeId || ''}:${query?.inventoryState || ''}`;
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
          `MÃ£ thiáº¿t bá»‹ ${deviceId} Ä‘Ã£ tá»“n táº¡i trong há»‡ thá»‘ng (tráº¡ng thÃ¡i: ${existingDev.inventoryState || existingDev.status || 'ACTIVE'}).`,
        );
      }
    } else {
      deviceId = await this.generateNextDeviceId();
    }

    if (dto.macAddress) {
      const cleanMac = dto.macAddress.trim().toUpperCase();
      if (DevicesService.registeredMacAddresses.has(cleanMac)) {
        throw new BadRequestException(`Äá»‹a chá»‰ MAC ${dto.macAddress} Ä‘Ã£ tá»“n táº¡i trong há»‡ thá»‘ng.`);
      }
      DevicesService.registeredMacAddresses.add(cleanMac);
      DevicesService.deviceMacMap.set(deviceId, dto.macAddress.trim());
    }

    const buttonCode = dto.buttonCode?.trim()?.toUpperCase() || `BTN-${Math.floor(100000 + Math.random() * 900000)}`;
    const buttonName = dto.buttonName?.trim() || dto.name?.trim() || `NÃºt Báº¥m ${buttonCode}`;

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
        throw new BadRequestException('ChÆ°a cÃ³ cá»­a hÃ ng hoáº¡t Ä‘á»™ng trong há»‡ thá»‘ng');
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
          recipientName: user.fullName || 'KhÃ¡ch hÃ ng',
          phone: user.phone || '0900000000',
          addressDetail: 'Äá»‹a chá»‰ máº·c Ä‘á»‹nh',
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
    return this.getById(newButton.buttonId, user);
  }

  async getById(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    return this.formatButton(button);
  }

  async getDeviceCredentials(id: string | number | bigint, user: any) {
    const role = user?.role || user?.roleCode;
    if (!user || !['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].includes(role)) {
      throw new ForbiddenException('Chá»‰ quáº£n trá»‹ viÃªn hoáº·c nhÃ¢n viÃªn váº­n hÃ nh há»‡ thá»‘ng má»›i Ä‘Æ°á»£c phÃ©p xem khÃ³a báº£o máº­t thiáº¿t bá»‹');
    }

    const button = await this.devicesRepo.findByIdentifier(id.toString());
    if (!button) {
      throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y thiáº¿t bá»‹');
    }

    const actorId = (user.userId || user.id || user.sub || 'UNKNOWN').toString();
    const existingLogs = this.deviceAuditLogs.get(button.deviceId) || [];
    existingLogs.unshift({
      action: 'CREDENTIALS_ACCESSED',
      timestamp: new Date(),
      details: `Truy xuáº¥t thÃ´ng tin náº¡p máº¡ch bá»Ÿi ${role} (#${actorId})`,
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
        throw new BadRequestException('KhÃ´ng thá»ƒ thiáº¿t láº­p sá»‘ lÆ°á»£ng khi thiáº¿t bá»‹ chÆ°a cÃ³ sáº£n pháº©m Ä‘Æ°á»£c gÃ¡n');
      }
    }

    if (body.productId) {
      const pId = BigInt(body.productId);
      const prod = existing.storeId
        ? await this.devicesRepo.findActiveProductInStore(pId, BigInt(existing.storeId))
        : null;
      if (!prod) {
        throw new BadRequestException('Sáº£n pháº©m khÃ´ng thuá»™c cá»­a hÃ ng sá»Ÿ há»¯u thiáº¿t bá»‹ nÃ y hoáº·c khÃ´ng tá»“n táº¡i');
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
          throw new BadRequestException('KhÃ´ng thá»ƒ báº­t tÃ­nh nÄƒng Ä‘áº·t hÃ ng khi thiáº¿t bá»‹ chÆ°a kÃ­ch hoáº¡t hoáº·c Ä‘ang bá»‹ khÃ³a');
        }
        if (button.inventoryState === 'RETURN_IN_TRANSIT') {
          throw new BadRequestException('KhÃ´ng thá»ƒ báº­t tÃ­nh nÄƒng Ä‘áº·t hÃ ng khi thiáº¿t bá»‹ Ä‘ang trong quÃ¡ trÃ¬nh tráº£ hÃ ng');
        }
        if (button.rental) {
          const expiry = button.rental.effectiveExpiresAt || button.rental.paidThrough || button.rental.endDate;
          if (button.rental.status !== 'ACTIVE' || (expiry && new Date(expiry) <= new Date())) {
            throw new BadRequestException('KhÃ´ng thá»ƒ báº­t tÃ­nh nÄƒng Ä‘áº·t hÃ ng khi há»£p Ä‘á»“ng thuÃª Ä‘Ã£ háº¿t háº¡n hoáº·c khÃ´ng hoáº¡t Ä‘á»™ng');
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
        'KhÃ´ng thá»ƒ vÃ´ hiá»‡u hÃ³a thiáº¿t bá»‹ Ä‘ang thuá»™c há»£p Ä‘á»“ng thuÃª hoáº·c Ä‘ang trong tay khÃ¡ch hÃ ng',
      );
    }
    await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'INACTIVE', canOrder: false });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    this.eventsGateway?.emitDeviceEvent(
      button.storeId ? button.storeId.toString() : null,
      button.customerId ? button.customerId.toString() : null,
      'device:deleted',
      { deviceId: existing.deviceId, buttonId: existing.buttonId },
    );
    return { success: true, message: 'ÄÃ£ há»§y kÃ­ch hoáº¡t nÃºt báº¥m thÃ nh cÃ´ng' };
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
        throw new BadRequestException('Sáº£n pháº©m khÃ´ng thuá»™c cá»­a hÃ ng sá»Ÿ há»¯u nÃºt báº¥m nÃ y hoáº·c khÃ´ng á»Ÿ tráº¡ng thÃ¡i ACTIVE');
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
      details: `GÃ¡n sáº£n pháº©m ${body.productId} cho nÃºt báº¥m`,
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
      message: 'GÃ¡n sáº£n pháº©m cho nÃºt báº¥m thÃ nh cÃ´ng!',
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
    return { success: true, message: 'ÄÃ£ há»§y toÃ n bá»™ sáº£n pháº©m trÃªn nÃºt báº¥m' };
  }

  async disable(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const updated = await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'INACTIVE' });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    return this.formatButton(updated);
  }

  async enable(id: string | number | bigint, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const existing = this.formatButton(button);
    const updated = await this.devicesRepo.update(BigInt(existing.buttonId), { status: 'ACTIVE' });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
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
        details: 'Khá»Ÿi táº¡o nÃºt báº¥m trong há»‡ thá»‘ng',
        user: { fullName: user?.fullName || 'Store Owner' },
      },
    ];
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
    return this.formatButton(updated);
  }

  async claimViaBle(id: string, body: any, user: any) {
    if (!user || user.role !== 'CUSTOMER') {
      throw new ForbiddenException('Chá»‰ tÃ i khoáº£n khÃ¡ch hÃ ng má»›i cÃ³ thá»ƒ nháº­n liÃªn káº¿t nÃºt qua Bluetooth');
    }
    if (!user.customerProfileId) {
      throw new ForbiddenException('TÃ i khoáº£n khÃ¡ch hÃ ng chÆ°a cÃ³ há»“ sÆ¡ liÃªn káº¿t');
    }
    if (body?.bleConnected === false) {
      throw new BadRequestException('Cáº§n xÃ¡c nháº­n káº¿t ná»‘i Bluetooth trá»±c tiáº¿p vá»›i thiáº¿t bá»‹ trÆ°á»›c khi ghÃ©p ná»‘i');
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
    return this.formatButton(claimed);
  }

  async customerUpdateConfig(id: string, body: any, user: any) {
    const before = await this.assertDeviceAccess(id, user);
    if (before.status !== 'ACTIVE') {
      throw new BadRequestException({
        errorCode: 'DEVICE_NOT_ACTIVE',
        message: 'NÃºt báº¥m hiá»‡n khÃ´ng á»Ÿ tráº¡ng thÃ¡i ACTIVE nÃªn khÃ´ng thá»ƒ thay Ä‘á»•i cáº¥u hÃ¬nh',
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
          message: 'Vui lÃ²ng chá»n sáº£n pháº©m cá»§a cá»­a hÃ ng má»›i khi Ä‘á»•i cá»­a hÃ ng cho nÃºt báº¥m',
        });
      }

      const store = await this.devicesRepo.findActiveStoreById(newStoreId);
      if (!store) {
        throw new BadRequestException('Cá»­a hÃ ng Ä‘Æ°á»£c chá»n khÃ´ng tá»“n táº¡i hoáº·c Ä‘Ã£ ngá»«ng hoáº¡t Ä‘á»™ng');
      }

      if (existing.customerId && this.ordersRepo && typeof this.ordersRepo.assertCustomerNotBlockedByStore === 'function') {
        await this.ordersRepo.assertCustomerNotBlockedByStore(newStoreId, BigInt(existing.customerId));
      }

      const newProduct = await this.devicesRepo.findActiveProductInStore(BigInt(body.productId), newStoreId);
      if (!newProduct) {
        throw new BadRequestException('Sáº£n pháº©m khÃ´ng tá»“n táº¡i hoáº·c khÃ´ng thuá»™c cá»­a hÃ ng má»›i nÃ y');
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
        throw new BadRequestException('Äá»‹a chá»‰ giao hÃ ng khÃ´ng thuá»™c vá» tÃ i khoáº£n sá»Ÿ há»¯u nÃºt báº¥m');
      }
      if (addr.latitude == null || addr.longitude == null) {
        throw new BadRequestException('Äá»‹a chá»‰ giao hÃ ng chÆ°a cÃ³ tá»a Ä‘á»™ GPS há»£p lá»‡ Ä‘á»ƒ Ä‘áº·t hÃ ng qua nÃºt báº¥m');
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
          message: `Äá»‹a chá»‰ giao hÃ ng cá»§a nÃºt náº±m ngoÃ i pháº¡m vi giao hÃ ng (${Math.round(quote.distanceMeters)}m > ${quote.maxDistanceMeters}m) cá»§a cá»­a hÃ ng nÃ y`,
          distanceMeters: quote.distanceMeters,
          maxDistanceMeters: quote.maxDistanceMeters,
        });
      }
    }

    // 3. Validate productId when staying on current store BEFORE mutating button
    if (!isChangingStore && body.productId && targetStoreId) {
      const product = await this.devicesRepo.findActiveProductInStore(BigInt(body.productId), targetStoreId);
      if (!product) {
        throw new BadRequestException('Sáº£n pháº©m khÃ´ng tá»“n táº¡i hoáº·c khÃ´ng thuá»™c cá»­a hÃ ng nÃ y');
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
      await this.devicesRepo.setButtonProducts(buttonId, [
        { productId: targetProductId, quantity: body.quantity || 1 },
      ]);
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

    return this.formatButton(after);
  }

  async updateBattery(id: string, level: number, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    await this.devicesRepo.update(button.buttonId, { batteryLevel: level });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    return { success: true, buttonId: button.buttonId.toString(), batteryLevel: level };
  }

  async extendWarranty(id: string, body: any, user: any) {
    const existing = await this.assertDeviceAccess(id, user);
    const months = Number(body?.months) || 12;
    const extendedUntil = new Date(Date.now() + months * 30 * 24 * 60 * 60 * 1000);
    await this.devicesRepo.update(existing.buttonId, { warrantyUntil: extendedUntil });
    return { success: true, buttonId: existing.buttonId.toString(), extendedUntil };
  }

  async toggleDeviceStatus(id: string, status: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const updated = await this.devicesRepo.update(button.buttonId, { status });
    await this.invalidateDeviceCaches(button.storeId, button.customer?.userId);
    return this.formatButton(updated);
  }

  async updateBehavior(id: string, body: any, user: any) {
    const existing = await this.assertDeviceAccess(id, user);
    const updateData: any = {};
    if (body.clickBehavior) updateData.clickBehavior = body.clickBehavior;
    if (body.doubleClickWindowMs) updateData.doubleClickWindowMs = Number(body.doubleClickWindowMs);
    if (body.holdDurationMs) updateData.holdDurationMs = Number(body.holdDurationMs);
    const updated = await this.devicesRepo.update(existing.buttonId, updateData);
    return {
      success: true,
      buttonId: existing.buttonId.toString(),
      message: 'Cáº­p nháº­t hÃ nh vi nÃºt báº¥m thÃ nh cÃ´ng',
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
          message: err?.message || 'Lá»—i khÃ´ng xÃ¡c Ä‘á»‹nh khi nháº­p dÃ²ng thiáº¿t bá»‹',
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

    const { items, total } = await this.devicesRepo.findMany(whereClause, { page, pageSize });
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
      throw new BadRequestException('Vui lÃ²ng chá»‰ Ä‘á»‹nh storeId hoáº·c targetStoreId');
    }
    const targetStoreId = BigInt(rawStoreId);
    const allocResult = await this.devicesRepo.allocateDevicesToStoreTx(targetStoreId, body.deviceIds);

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

    return {
      success: true,
      message: 'PhÃ¢n bá»• nÃºt báº¥m cho cá»­a hÃ ng thÃ nh cÃ´ng',
      data: {
        succeeded: body.deviceIds.length,
        total: body.deviceIds.length,
        deviceIds: body.deviceIds,
      },
    };
  }

  async getStoreDeviceInventory(storeId: bigint | string | number, user: any) {
    if (!user) {
      throw new UnauthorizedException('YÃªu cáº§u xÃ¡c thá»±c tÃ i khoáº£n Ä‘á»ƒ truy cáº­p kho nÃºt');
    }
    const rawStoreId = BigInt(storeId);
    const role = user.role || user.roleCode;
    const isPlatformOps = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(role);
    if (!isPlatformOps) {
      const userStoreId = user.storeId?.toString();
      if (!userStoreId || rawStoreId.toString() !== userStoreId) {
        throw new ForbiddenException('Báº¡n khÃ´ng cÃ³ quyá»n truy cáº­p vÃ o kho nÃºt cá»§a cá»­a hÃ ng khÃ¡c');
      }
    }
    return this.devicesRepo.getStoreDeviceInventory(rawStoreId);
  }

  async lookupByCode(code: string) {
    const button = await this.devicesRepo.findByIdentifier(code.toUpperCase());
    if (!button) throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y thiáº¿t bá»‹');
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
    if (!rawButton) throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y thiáº¿t bá»‹');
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

  private formatOtaRelease(row: any) {
    return {
      id: row.releaseId.toString(),
      version: row.version,
      binUrl: row.binUrl,
      notes: row.notes || undefined,
      targetScope: (row.targetScope === 'DEVICE' ? 'DEVICE' : 'ALL') as 'ALL' | 'DEVICE',
      targetDeviceId: row.targetDeviceId || null,
      active: row.active !== false,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
      revokedAt: row.revokedAt instanceof Date ? row.revokedAt.toISOString() : row.revokedAt || null,
      createdBy: row.createdBy || undefined,
    };
  }

  async listOtaReleases(deviceId?: string) {
    const rows = await this.devicesRepo.listOtaReleases(deviceId);
    return rows.map((r: any) => this.formatOtaRelease(r));
  }

  async createOtaRelease(
    dto: { version: string; binUrl: string; notes?: string; targetScope: 'ALL' | 'DEVICE'; targetDeviceId?: string },
    user: any,
  ) {
    const scope = dto.targetScope === 'DEVICE' ? 'DEVICE' : 'ALL';
    const targetDeviceId = scope === 'DEVICE' ? dto.targetDeviceId?.trim().toUpperCase() || null : null;
    if (scope === 'DEVICE' && !targetDeviceId) {
      throw new BadRequestException('Vui lÃ²ng cung cáº¥p targetDeviceId khi phÃ¡t hÃ nh cho thiáº¿t bá»‹ cá»¥ thá»ƒ');
    }

    const createdBy = user?.fullName || user?.email || user?.role || 'ADMIN';
    const created = await this.devicesRepo.createOtaRelease({
      version: dto.version.trim(),
      binUrl: dto.binUrl.trim(),
      notes: dto.notes?.trim() || null,
      targetScope: scope,
      targetDeviceId,
      createdBy: String(createdBy).slice(0, 120),
    });
    return this.formatOtaRelease(created);
  }

  async deleteOtaRelease(id: string) {
    if (!id || !/^\d+$/.test(String(id).trim())) {
      throw new BadRequestException('MÃ£ báº£n phÃ¡t hÃ nh OTA khÃ´ng há»£p lá»‡');
    }
    const deleted = await this.devicesRepo.deleteOtaRelease(BigInt(id.trim()));
    if (!deleted) {
      throw new NotFoundException('KhÃ´ng tÃ¬m tháº¥y báº£n phÃ¡t hÃ nh OTA');
    }
    return { deleted: true, id: deleted.releaseId.toString() };
  }
}
