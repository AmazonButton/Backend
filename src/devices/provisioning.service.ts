import { DevicesService } from './devices.service';
import {
  Optional,
  Injectable,
  NotFoundException,
  BadRequestException,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotImplementedException,
  Logger,
  Inject,
} from '@nestjs/common';
import { ProvisioningRepository } from './provisioning.repository';
import { CryptoService } from '../security/crypto.service';
import { EventsGateway } from '../websocket/events.gateway';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import * as crypto from 'crypto';
import {
  POSTGRES_BIGINT_MAX,
  parsePositivePostgresBigInt,
} from '../common/utils/validation.util';

// activeSessions migrated to PostgreSQL provisioning_sessions

@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);
  private static readonly MAX_FAILED_ATTEMPTS = 500;
  // usedNonces migrated to PostgreSQL device_nonces
  private failedAttempts: Array<{
    type: string;
    deviceId: string;
    ip?: string;
    reason: string;
    timestamp: Date;
  }> = [];

  private recordFailedAttempt(attempt: {
    type: string;
    deviceId: string;
    ip?: string;
    reason: string;
    timestamp: Date;
  }) {
    if (this.failedAttempts.length >= ProvisioningService.MAX_FAILED_ATTEMPTS) {
      this.failedAttempts.shift();
    }
    this.failedAttempts.push(attempt);
  }

  constructor(
    @Inject(ProvisioningRepository) private readonly provRepo: ProvisioningRepository,
    @Inject(CryptoService) private readonly cryptoService: CryptoService,
    @Inject(EventsGateway) private readonly eventsGateway: EventsGateway,
    @Optional() private readonly cacheService?: DashboardCacheService,
  ) {}

  private async invalidateDeviceCaches(
    storeId?: string | number | bigint | null,
    custodyStoreId?: string | number | bigint | null,
    customerUserId?: string | number | bigint | null,
  ) {
    if (!this.cacheService) return;
    try {
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('devices:list:'),
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidatePrefix('admin:operations'),
      ];
      for (const sid of [storeId, custodyStoreId]) {
        if (sid != null) {
          promises.push(this.cacheService.invalidatePrefix(`dash:store:${sid.toString()}:`));
          promises.push(this.cacheService.invalidatePrefix(`staff:dashboard:store:${sid.toString()}:`));
        }
      }
      if (customerUserId != null) {
        const uid = customerUserId.toString();
        promises.push(
          this.cacheService.invalidateKey(`customer:dashboard:${uid}`),
          this.cacheService.invalidateKey(`customer:devices:${uid}`),
        );
      }
      await Promise.all(promises);
    } catch (_) {}
  }

  private async resolveDeviceFromInput(inputStr: string): Promise<{ button: any; token: string }> {
    if (!inputStr) throw new BadRequestException('Mã thiết bị hoặc mã QR rỗng');

    let targetId = inputStr.trim();
    if (targetId.includes('/device/')) {
      const match = targetId.match(/\/device\/([^\/\s]+)/i);
      if (match && match[1]) {
        targetId = match[1];
      }
    } else if (targetId.toUpperCase().startsWith('SOBPAIR://')) {
      targetId = targetId.substring(10).split('/')[0];
    }

    const trimmed = targetId.trim().toUpperCase();
    const button = await this.provRepo.findButtonByIdentifier(trimmed);

    if (button) {
      return { button, token: 'direct_pin' };
    }

    throw new BadRequestException(`Không tìm thấy nút bấm với mã "${inputStr}". Vui lòng kiểm tra lại.`);
  }

  async createSession(body: { qrPayload?: string; deviceId?: string; token?: string; code?: string }) {
    const rawInput = body.code || body.qrPayload || body.deviceId;
    if (!rawInput) {
      throw new BadRequestException('Vui lòng cung cấp mã số thiết bị hoặc mã QR');
    }

    let token = body.token;
    if (body.qrPayload) {
      const match = body.qrPayload.match(/\/token\/([^\/\s\?]+)/i) || body.qrPayload.match(/[?&]token=([^&\s]+)/i);
      if (match && match[1]) {
        token = match[1];
      }
    }

    // Require valid pairing token or QR payload with token
    if (!token) {
      throw new UnauthorizedException('Yêu cầu mã ghép nối (Pairing Token) hoặc mã QR hợp lệ để khởi tạo phiên');
    }

    const { button } = await this.resolveDeviceFromInput(rawInput);
    if (!button) {
      throw new NotFoundException('Không tìm thấy thiết bị');
    }

    const tokenHash = DevicesService.hashToken(token);

    const sessionId = `sess_${crypto.randomBytes(12).toString('hex')}`;
    const sessionData = {
      sessionId,
      deviceId: button.deviceId,
      buttonId: button.buttonId.toString(),
      storeId: button.storeId ? button.storeId.toString() : null,
      storeName: button.store?.name,
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      createdAt: new Date(),
    };
    const sessionHash = crypto.createHash('sha256').update(sessionId).digest('hex');

    // ATOMIC TRANSACTION: Consume token and create session in a single database transaction
    try {
      await this.provRepo.createSessionAtomicTx(
        button.deviceId,
        tokenHash,
        sessionId,
        sessionHash,
        button.buttonId,
        sessionData,
        sessionData.expiresAt,
      );
    } catch (err: any) {
      this.recordFailedAttempt({
        type: 'INVALID_PAIRING_TOKEN',
        deviceId: button.deviceId,
        reason: 'Mã token ghép nối không hợp lệ, đã hết hạn hoặc đã qua sử dụng',
        timestamp: new Date(),
      });
      throw new UnauthorizedException('Mã token ghép nối không hợp lệ, đã hết hạn hoặc đã qua sử dụng');
    }

    DevicesService.markPairingTokenUsed(button.deviceId, token);

    return {
      success: true,
      data: sessionData, // Neither raw token nor tokenHash is exposed to client!
    };
  }

  async verifySession(sessionId: string) {
    const session = await this.provRepo.findProvisioningSession(sessionId);
    if (!session) {
      throw new NotFoundException('Phiên ghép nối không tồn tại hoặc đã hết hạn');
    }
    const safeData = session.session_data || {};
    return { success: true, valid: true, data: safeData };
  }

  async getSession(sessionId: string) {
    return this.verifySession(sessionId);
  }

    async confirmPairing(sessionId: string, dto: any, user: any) {
    const customerId = user?.customerProfileId
      ? BigInt(user.customerProfileId)
      : user?.customerId
      ? BigInt(user.customerId)
      : null;

    if (!customerId) {
      throw new UnauthorizedException('Chỉ khách hàng cá nhân có hồ sơ mới có thể kích hoạt ghép nối thiết bị');
    }

    if (parsePositivePostgresBigInt(dto?.productId) === null) {
      throw new BadRequestException(
        `Mã sản phẩm (productId) không hợp lệ (chỉ chấp nhận số nguyên dương BIGINT 1..${POSTGRES_BIGINT_MAX.toString()})`,
      );
    }

    try {
      const result = await this.provRepo.confirmPairingAtomicTx(sessionId, customerId, {
        deviceId: dto.deviceId,
        buttonName: dto.buttonName,
        productId: dto.productId,
        addressId: dto.addressId,
      });

      const provisionedPayload = {
        deviceId: result.deviceId,
        buttonName: result.buttonName,
        customerId: result.customerId,
        storeId: result.storeId,
      };
      this.eventsGateway.emitToStore(result.storeId, 'DEVICE_PROVISIONED', provisionedPayload);
      if (result.customerId) {
        this.eventsGateway.emitToCustomer?.(result.customerId.toString(), 'DEVICE_PROVISIONED', provisionedPayload);
      }
      this.eventsGateway.emitToHardwareOps?.('DEVICE_PROVISIONED', provisionedPayload);

      return {
        success: true,
        message: 'Kích hoạt sở hữu và ghép nối thiết bị thành công!',
        data: result,
      };
    } catch (err: any) {
      this.rethrowProvisioningTxError(err, 'Lỗi hệ thống khi xác nhận ghép nối');
    }
  }

  private rethrowProvisioningTxError(err: any, fallbackMessage: string): never {
    if (err instanceof HttpException) {
      throw err;
    }
    const msg = err?.message || '';
    if (msg.startsWith('NOT_FOUND:')) throw new NotFoundException(msg.replace('NOT_FOUND: ', ''));
    if (msg.startsWith('CONFLICT:')) throw new ConflictException(msg.replace('CONFLICT: ', ''));
    if (msg.startsWith('BAD_REQUEST:')) throw new BadRequestException(msg.replace('BAD_REQUEST: ', ''));
    this.logger.error(`${fallbackMessage}:`, err);
    throw new InternalServerErrorException(fallbackMessage);
  }

  async cancelSession(sessionId: string) {
    await this.provRepo.deleteProvisioningSession(sessionId);
    return { success: true, message: 'Đã hủy phiên ghép nối' };
  }

  async bootstrap(headers: any, body: any) {
    const deviceId = headers['x-device-id'] || headers['x-deviceid'];
    const signature = headers['x-signature'];
    const timestamp = headers['x-timestamp'];
    const nonce = headers['x-nonce'];

    // Enforce HMAC authentication for physical ESP32 bootstrap
    if (!deviceId || !signature || !timestamp || !nonce) {
      throw new UnauthorizedException('Yêu cầu bắt buộc phải có chữ ký HMAC-SHA256 (x-device-id, x-signature, x-timestamp, x-nonce)');
    }

    // Must find device in DB first via Repository - NEVER bootstrap unregistered devices!
    const button = await this.provRepo.findButtonByIdentifier(deviceId);
    if (!button) {
      throw new NotFoundException(`Thiết bị không tồn tại trong hệ thống: ${deviceId}`);
    }

    // 1. Verify timestamp freshness first (strictly within 300s)
    const nowSec = Math.floor(Date.now() / 1000);
    const reqTime = parseInt(timestamp, 10);
    if (isNaN(reqTime) || Math.abs(nowSec - reqTime) > 300) {
      throw new UnauthorizedException('Chữ ký HMAC đã hết hạn (lệch > 300s)');
    }

    // 2. Strictly enforce device-specific secret from DB - ZERO FALLBACK!
    const secret = (button as any).hmacSecret;
    if (!secret) {
      throw new UnauthorizedException('Thiết bị chưa được cấu hình khóa bảo mật HMAC');
    }

    // 3. Verify HMAC Signature FIRST (prevents Nonce Poisoning DoS)
    const bodyJson = typeof body === 'string' ? body : JSON.stringify(body || {});
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`${deviceId}:${timestamp}:${nonce}:${bodyJson}`)
      .digest('hex');

    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new UnauthorizedException('Chữ ký HMAC không hợp lệ');
    }

    // 4. Consume Nonce ONLY AFTER signature is verified (Atomic PostgreSQL insert with 5-minute TTL)
    const nonceConsumed = await this.provRepo.consumeDeviceNonce(deviceId, nonce);
    if (!nonceConsumed) {
      this.recordFailedAttempt({
        type: 'REPLAY_ATTACK',
        deviceId,
        reason: 'Phát hiện Replay Attack: Nonce đã được sử dụng',
        timestamp: new Date(),
      });
      throw new ConflictException('Phát hiện tấn công phát lại (Replay Attack): Nonce đã được sử dụng');
    }

    return {
      success: true,
      message: 'Bootstrap thiết bị thành công',
      data: { serverTime: Date.now() },
    };
  }

  private async assertDeviceAccess(id: string, user: any) {
    if (!user) {
      throw new ForbiddenException('Thiếu thông tin người thực hiện');
    }
    const button = await this.provRepo.findButtonByIdentifier(id);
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
      if (!userStoreId || !button.storeId || button.storeId.toString() !== userStoreId) {
        throw new ForbiddenException('Thiết bị không thuộc phạm vi cửa hàng của bạn');
      }
      return button;
    }
    throw new ForbiddenException('Bạn không có quyền thực hiện thao tác trên thiết bị này');
  }

  async claim(id: string, body: any, user: any) {
    throw new BadRequestException(
      'Quy trình kích hoạt sở hữu thiết bị cũ không còn được hỗ trợ. Bắt buộc kích hoạt qua phiên ghép nối bảo mật (POST /api/v1/provisioning/sessions/:id/confirmation)',
    );
  }

  async unclaim(id: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const expectedCustomerId =
      user?.role === 'CUSTOMER' && user?.customerProfileId ? BigInt(user.customerProfileId) : null;

    try {
      await this.provRepo.unclaimDeviceAtomicTx(button.buttonId, expectedCustomerId);
    } catch (err: any) {
      this.rethrowProvisioningTxError(err, 'Lỗi hệ thống khi hủy sở hữu thiết bị');
    }

    const unclaimPayload = {
      deviceId: button.deviceId,
      buttonId: button.buttonId?.toString(),
      status: 'UNASSIGNED',
      action: 'UNCLAIMED',
    };
    this.eventsGateway?.emitDeviceEvent?.(
      button.storeId ? button.storeId.toString() : null,
      button.customerId ? button.customerId.toString() : null,
      'device:configured',
      unclaimPayload,
    );
    this.eventsGateway?.emitToHardwareOps?.('device:configured', unclaimPayload);

    return {
      success: true,
      message: 'Đã hủy sở hữu và tách liên kết thiết bị thành công',
      data: { deviceId: button.deviceId, status: 'UNASSIGNED' },
    };
  }

  async transfer(id: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);

    const token = `tok_${crypto.randomBytes(8).toString('hex')}`;
    const tokenHash = DevicesService.hashToken(token);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const expectedCustomerId =
      user?.role === 'CUSTOMER' && user?.customerProfileId ? BigInt(user.customerProfileId) : null;

    try {
      await this.provRepo.initiateTransferAtomicTx(button.buttonId, tokenHash, expiresAt, expectedCustomerId);
    } catch (err: any) {
      this.rethrowProvisioningTxError(err, 'Lỗi hệ thống khi tạo mã chuyển giao thiết bị');
    }

    DevicesService.setPairingTokenMemory(button.deviceId, token, tokenHash, expiresAt.getTime());
    const transferPayload = {
      deviceId: button.deviceId,
      buttonId: button.buttonId?.toString(),
      status: 'TRANSFER_PENDING',
      action: 'TRANSFER_INITIATED',
    };
    this.eventsGateway?.emitDeviceEvent?.(
      button.storeId ? button.storeId.toString() : null,
      button.customerId ? button.customerId.toString() : null,
      'device:configured',
      transferPayload,
    );
    this.eventsGateway?.emitToHardwareOps?.('device:configured', transferPayload);

    return {
      success: true,
      message: 'Tạo mã chuyển giao thiết bị thành công',
      data: {
        deviceId: button.deviceId,
        token,
        status: 'TRANSFER_PENDING',
        qrPayload: `SOBPAIR://device/${button.deviceId}/token/${token}`,
      },
    };
  }

  async factoryReset(id: string, user: any) {
    const button = await this.assertDeviceAccess(id, user);
    const role = String(user?.role || user?.roleCode || '').toUpperCase();
    const isPlatformOps = ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF'].includes(role);

    try {
      await this.provRepo.factoryResetAtomicTx(button.buttonId, {
        returnToWarehouse: isPlatformOps,
      });
    } catch (err: any) {
      this.rethrowProvisioningTxError(err, 'Lỗi hệ thống khi khôi phục cài đặt gốc thiết bị');
    }

    await this.invalidateDeviceCaches(
      button.storeId,
      (button as any).custodyStoreId,
      (button as any).customer?.userId,
    );

    const resetPayload = {
      deviceId: button.deviceId,
      buttonId: button.buttonId?.toString(),
      status: isPlatformOps ? 'UNASSIGNED' : 'INACTIVE',
      inventoryState: isPlatformOps ? 'IN_PLATFORM_WAREHOUSE' : 'ALLOCATED_TO_STORE',
      timestamp: new Date().toISOString(),
    };
    if (button.storeId) {
      this.eventsGateway?.emitToStore?.(button.storeId.toString(), 'DEVICE_FACTORY_RESET', resetPayload);
    }
    if ((button as any).custodyStoreId && (button as any).custodyStoreId.toString() !== button.storeId?.toString()) {
      this.eventsGateway?.emitToStore?.((button as any).custodyStoreId.toString(), 'DEVICE_FACTORY_RESET', resetPayload);
    }
    if (button.customerId) {
      this.eventsGateway?.emitToCustomer?.(button.customerId.toString(), 'DEVICE_FACTORY_RESET', resetPayload);
    }
    this.eventsGateway?.emitToHardwareOps?.('DEVICE_FACTORY_RESET', resetPayload);

    return {
      success: true,
      message: isPlatformOps
        ? 'Đã khôi phục cài đặt gốc và đưa thiết bị về kho hệ thống thành công'
        : 'Đã khôi phục cài đặt gốc thiết bị thành công',
      data: {
        deviceId: button.deviceId,
        status: isPlatformOps ? 'UNASSIGNED' : 'INACTIVE',
        ...(isPlatformOps
          ? {
              inventoryState: 'IN_PLATFORM_WAREHOUSE',
              custodyStoreId: null,
            }
          : {}),
      },
    };
  }

  async changeWifi(id: string, user: any, body?: any) {
    throw new NotImplementedException({
      message:
        'Cấu hình Wi-Fi qua cloud đã ngừng hỗ trợ. Vui lòng kết nối trực tiếp thiết bị qua Bluetooth (BLE) hoặc USB để cấu hình Wi-Fi.',
      errorCode: 'WIFI_CLOUD_PROVISIONING_UNSUPPORTED',
      data: {
        deviceId: id,
        provisioningMethod: 'BLE_OR_USB',
        supportedChannels: ['BLE', 'USB'],
      },
    });
  }

  getSecurityIncidents() {
    return this.failedAttempts;
  }
}
