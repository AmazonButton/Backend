import * as crypto from 'crypto';
import { Injectable, BadRequestException, ConflictException, InternalServerErrorException, NotFoundException, Inject, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { NotificationsService } from '../notifications/notifications.service';
import { calculateHaversineDistanceMeters, toValidCoordinates } from '../common/utils/geo.util';
import { parseKeypadActionString } from './dto/iot-event.dto';
import { UpdateIotConfigDto } from './dto/update-iot-config.dto';

const processedRequests = new Map<string, any>();

// Clean up processedRequests older than 5 minutes
const cleanupTimer = setInterval(() => {
  if (processedRequests.size > 1000) {
    processedRequests.clear();
  }
}, 300000);
if (cleanupTimer && typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

@Injectable()
export class IotService {
  private readonly logger = new Logger(IotService.name);
  public readonly deviceCooldowns = new Map<string, number>();
  public readonly inFlightRequests = new Set<string>();
  public readonly debounceCooldownMs = 2500;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OrdersService) private readonly ordersService: OrdersService,
    @Optional() private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(NotificationsService) private readonly notificationsService?: NotificationsService,
  ) { }

  async handleEvent(
    device: any,
    body: any,
  ): Promise<{
    success: boolean;
    isDuplicate?: boolean;
    code?: string;
    action?: string;
    message: string;
    data?: Record<string, any>;
  }> {
    const parsedAction = parseKeypadActionString(body.action);
    const rawEvent = body.eventType || (parsedAction ? 'KEYPAD_ORDER' : body.action) || 'SINGLE_PRESS';
    const rawEventUpper = String(rawEvent).toUpperCase();
    const eventType =
      rawEventUpper === 'SINGLE_PRESS' && parsedAction ? 'KEYPAD_ORDER' : rawEventUpper;
    const effectiveKeyCode = body.keyCode ?? parsedAction?.keyCode;
    const effectiveQuantity = body.quantity ?? parsedAction?.quantity;
    const { requestId, battery = 100, rssi = -50 } = body;

    if (!requestId) {
      throw new BadRequestException('Thiếu trường requestId');
    }

    const rawDeviceId = device?.buttonId || device?.deviceId || device?.id;
    if (!rawDeviceId) {
      throw new BadRequestException('Thiết bị không xác định hợp lệ (Thiếu buttonId/deviceId)');
    }
    const deviceId = BigInt(rawDeviceId);
    const reqKey = `${deviceId.toString()}:${requestId}`;

    // 0. Early Idempotency Check (Network Re-transmission & In-Flight Concurrency)
    if (processedRequests.has(reqKey)) {
      const cached = processedRequests.get(reqKey);
      const cachedOrderId = cached?.order?.orderId || cached?.orderId;
      return {
        success: true,
        isDuplicate: true,
        message: 'Yêu cầu trùng lặp đã được ngăn chặn (Idempotency Key)',
        data: {
          orderId: cachedOrderId ? cachedOrderId.toString() : undefined,
          isDuplicate: true,
        },
      };
    }

    if (this.inFlightRequests.has(reqKey)) {
      return {
        success: true,
        isDuplicate: true,
        message: 'Yêu cầu đang được xử lý bởi một tiến trình khác (In-Flight Concurrency)',
        data: {
          isDuplicate: true,
        },
      };
    }

    // 1. Handle Heartbeat BEFORE cooldown or inFlightRequests (no order creation, no idempotency lock needed)
    if (eventType === 'HEARTBEAT') {
      let syncedActiveStoreId: string | undefined;
      if (body.activeStoreId !== undefined && body.activeStoreId !== null) {
        const syncRes = await this.syncConfigFromDevice(device, { activeStoreId: body.activeStoreId });
        syncedActiveStoreId = syncRes?.data?.activeStoreId ?? String(body.activeStoreId);
      }

      const hbPayload = {
        deviceId: device.deviceId,
        batteryLevel: battery,
        wifiRSSI: rssi,
        ...(syncedActiveStoreId ? { activeStoreId: syncedActiveStoreId } : {}),
        lastSeenAt: new Date(),
      };
      if (device.storeId) {
        this.ordersService['eventsGateway']?.emitToStore(device.storeId.toString(), 'DEVICE_HEARTBEAT', hbPayload);
      }
      if (device.customerId) {
        this.ordersService['eventsGateway']?.emitToCustomer(device.customerId.toString(), 'DEVICE_HEARTBEAT', hbPayload);
      }
      return {
        success: true,
        code: 'DEVICE_HEARTBEAT_ACK',
        message: 'Ghi nhận nhịp tim thiết bị thành công!',
        data: {
          deviceId: device.deviceId,
          ...(syncedActiveStoreId ? { activeStoreId: syncedActiveStoreId } : {}),
        },
      };
    }

    // 1b. Handle standalone Hardware / Diagnostic Fault events BEFORE debounce or order creation
    if (['HARDWARE_FAULT', 'BUTTON_STUCK', 'CHILD_SPAM_DETECTED'].includes(eventType)) {
      await this.checkAndDispatchDeviceAlerts(device, {
        battery,
        eventType,
        faultCode: body.faultCode || eventType,
        rssi,
        pressCount: body.pressCount,
        ipAddress: body.ipAddress,
        firmwareVersion: body.firmwareVersion,
      });

      const faultResult = {
        success: true,
        code: 'DEVICE_FAULT_RECORDED',
        message: 'Đã ghi nhận cảnh báo sự cố phần cứng!',
        data: {
          deviceId: device.deviceId,
          eventType,
          faultType: body.faultCode || eventType,
        },
      };
      processedRequests.set(reqKey, faultResult);
      return faultResult;
    }

    if (
      (eventType === 'KEYPAD_ORDER' || parsedAction != null) &&
      effectiveQuantity !== undefined &&
      effectiveQuantity !== null
    ) {
      const parsedQty = Number(effectiveQuantity);
      if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 99) {
        throw new BadRequestException('Số lượng đặt hàng KEYPAD_ORDER phải là số nguyên từ 1 đến 99');
      }
    }

    // 2. Hardware switch debounce / anti-jamming check (for NEW distinct presses)
    const now = Date.now();
    const lastPressTime = this.deviceCooldowns.get(device.deviceId || rawDeviceId.toString()) || 0;
    if (now - lastPressTime < this.debounceCooldownMs) {
      return {
        success: false,
        code: 'BUTTON_DEBOUNCE_ACTIVE',
        message: 'Nút bấm đang trong thời gian giãn cách chống kẹt phím (Debounce cooldown). Vui lòng thử lại sau giây lát.',
        data: {
          deviceId: device.deviceId || rawDeviceId.toString(),
          retryAfterMs: this.debounceCooldownMs - (now - lastPressTime),
        },
      };
    }
    this.deviceCooldowns.set(device.deviceId || rawDeviceId.toString(), now);
    this.inFlightRequests.add(reqKey);

    try {
      // 3. Handle CANCEL action requested via double press
      if (eventType === 'CANCEL') {
        const pendingOrder = await this.prisma.order.findFirst({
          where: { buttonId: device.buttonId, orderStatus: 'PENDING' },
          orderBy: { orderDate: 'desc' },
        });

        if (pendingOrder) {
          const cancelWindowSeconds = Number(device.cancelWindowSeconds ?? 120);
          const elapsedSeconds = (Date.now() - new Date(pendingOrder.createdAt).getTime()) / 1000;
          if (elapsedSeconds > cancelWindowSeconds) {
            return {
              success: false,
              action: 'CANCEL_ORDER',
              code: 'CANCEL_WINDOW_EXPIRED',
              message: `Đã hết thời gian cho phép hủy đơn hàng (${cancelWindowSeconds} giây kể từ khi đặt đơn).`,
            };
          }

          const cancelled = await this.ordersService.cancelOrder(
            pendingOrder.orderId,
            'Khách bấm nút vật lý để hủy đơn',
          );
          return {
            success: true,
            action: 'CANCEL_ORDER',
            code: 'ORDER_CANCELLED',
            message: 'Đã hủy đơn hàng đang chờ thành công!',
            data: cancelled,
          };
        }

        return {
          success: true,
          action: 'CANCEL_ORDER',
          code: 'NO_ACTIVE_ORDER',
          message: 'Không có đơn hàng nào đang chờ xử lý cần hủy.',
        };
      }

      // 3b. Handle physical FACTORY_RESET (10s button hold)
      if (eventType === 'FACTORY_RESET') {
        // Nút đang thuê hoặc đang chờ thu hồi phải đi qua quy trình hợp đồng/trả nút (72h, kiểm tra), không reset vật lý
        if (device.rentalId != null) {
          throw new ConflictException({
            statusCode: 409,
            code: 'DEVICE_BOUND_TO_RENTAL',
            message: 'Nút đang thuộc hợp đồng thuê. Vui lòng trả nút qua ứng dụng trước khi khôi phục cài đặt gốc.',
          });
        }
        const pendingReturnCount = (this.prisma as any).rentalReturn?.count
          ? await this.prisma.rentalReturn.count({
              where: { buttonId: device.buttonId, status: 'PENDING_RECEIPT' },
            })
          : 0;
        if (pendingReturnCount > 0) {
          throw new ConflictException({
            statusCode: 409,
            code: 'DEVICE_RETURN_PENDING',
            message: 'Nút đang có yêu cầu trả đang chờ tiếp nhận. Không thể khôi phục cài đặt gốc lúc này.',
          });
        }
        const prevCustomerId = device.customerId ? device.customerId.toString() : null;
        const targetState = device.custodyStoreId ? 'ALLOCATED_TO_STORE' : 'IN_PLATFORM_WAREHOUSE';

        await this.prisma.$transaction(async (tx) => {
          await tx.buttonProduct.deleteMany({ where: { buttonId: device.buttonId } });
          if ((tx as any).buttonKeymap?.deleteMany) {
            await (tx as any).buttonKeymap.deleteMany({ where: { buttonId: device.buttonId } });
          }
          await tx.ioTButton.update({
            where: { buttonId: device.buttonId },
            data: {
              customerId: null,
              addressId: null,
              activeStoreId: null,
              deployedTemplateId: null,
              customerChildLock: false,
              inventoryState: targetState,
            },
          });
        });

        await Promise.resolve(this.cacheService?.invalidatePrefix?.('devices:')).catch(() => { });

        const resetPayload = {
          deviceId: device.deviceId,
          buttonId: device.buttonId.toString(),
          inventoryState: targetState,
          timestamp: new Date().toISOString(),
        };
        const gateway = this.ordersService['eventsGateway'];
        if (gateway) {
          if (device.storeId) {
            gateway.emitToStore(device.storeId.toString(), 'DEVICE_FACTORY_RESET', resetPayload);
          }
          if ((device as any).custodyStoreId && (device as any).custodyStoreId.toString() !== device.storeId?.toString()) {
            gateway.emitToStore?.((device as any).custodyStoreId.toString(), 'DEVICE_FACTORY_RESET', resetPayload);
          }
          if (prevCustomerId) {
            gateway.emitToCustomer(prevCustomerId, 'DEVICE_FACTORY_RESET', resetPayload);
          }
          gateway.emitToHardwareOps?.('DEVICE_FACTORY_RESET', resetPayload);
        }

        return {
          success: true,
          code: 'DEVICE_FACTORY_RESET_OK',
          message: 'Thiết bị đã được khôi phục về trạng thái trắng và gỡ liên kết người dùng!',
          data: {
            deviceId: device.deviceId,
            inventoryState: targetState,
            timestamp: resetPayload.timestamp,
          },
        };
      }

      // 4. Multi-instance atomic idempotency lease acquisition with Fencing Token in PostgreSQL (Fail-Closed)
      const leaseToken = crypto.randomUUID();
      try {
        const insertRes = await this.prisma.$queryRawUnsafe<any[]>(
          `INSERT INTO iot_idempotency_keys (device_id, request_id, status, lease_token, locked_until)
         VALUES ($1, $2, 'PROCESSING', $3, NOW() + INTERVAL '30 seconds')
         ON CONFLICT (device_id, request_id) DO UPDATE
           SET status = 'PROCESSING',
               lease_token = $3,
               locked_until = NOW() + INTERVAL '30 seconds',
               updated_at = NOW()
           WHERE iot_idempotency_keys.status = 'FAILED'
              OR (iot_idempotency_keys.status = 'PROCESSING' AND iot_idempotency_keys.locked_until < NOW())
         RETURNING id, status, lease_token, order_id`,
          deviceId,
          requestId,
          leaseToken,
        );

        if (!insertRes || insertRes.length === 0) {
          // Row exists and is not eligible for acquisition (COMPLETED or active PROCESSING)
          const existingRow = await this.prisma.$queryRawUnsafe<any[]>(
            `SELECT status, order_id, locked_until FROM iot_idempotency_keys WHERE device_id = $1 AND request_id = $2`,
            deviceId,
            requestId,
          );
          const existing = existingRow?.[0];
          const existingOrderId = existing?.order_id;

          return {
            success: true,
            isDuplicate: true,
            message: existing?.status === 'COMPLETED'
              ? 'Yêu cầu trùng lặp đã được ngăn chặn (Idempotency Key)'
              : 'Yêu cầu đang được xử lý bởi một tiến trình khác (In-Flight Concurrency)',
            data: {
              orderId: existingOrderId ? existingOrderId.toString() : undefined,
              isDuplicate: true,
            },
          };
        }
      } catch (dbErr: any) {
        this.logger.error(`Idempotency verification error: ${dbErr.message}`);
        throw new InternalServerErrorException('Lỗi hệ thống khi xác thực tính duy nhất của yêu cầu (Fail-Closed)');
      }

      // Check low battery / hardware faults and dispatch alerts
      await this.checkAndDispatchDeviceAlerts(device, {
        battery,
        eventType,
        faultCode: body.faultCode,
        rssi,
        pressCount: body.pressCount,
      });

      // 5. Emit real-time tactile pressing animation to web UI
      const notifyStoreId = body.storeId || device.activeStoreId || device.storeId;
      const pressingPayload = {
        deviceId: device.deviceId,
        buttonName: device.buttonName || 'Smart Order Button',
        message: 'Nút vật lý đang được bấm...',
      };
      if (device.customerId) {
        this.ordersService['eventsGateway']?.emitToCustomer(device.customerId.toString(), 'BUTTON_PRESSING', pressingPayload);
      }
      if (notifyStoreId) {
        this.ordersService['eventsGateway']?.emitToStore(notifyStoreId.toString(), 'BUTTON_PRESSING', pressingPayload);
      }

      // 6. Create Order with atomic completion & failure recovery in PostgreSQL
      try {
        const orderResult = await this.ordersService.handleButtonEvent(device, {
          eventType,
          action: body.action,
          requestId,
          paymentMethod: body.paymentMethod || 'COD',
          // Phí giao hàng do server tính (delivery eligibility), không tin giá trị từ thiết bị
          shippingFee: 0,
          battery,
          rssi,
          storeId: body.storeId,
          productId: body.productId,
          quantity: effectiveQuantity,
          keyCode: effectiveKeyCode,
        });

        if (eventType === 'KEYPAD_ORDER') {
          await Promise.resolve(this.cacheService?.invalidatePrefix?.('devices:')).catch(() => { });
        }

        const targetCreatedOrderId = (orderResult as any)?.order?.orderId || (orderResult as any)?.orderId;

        // Mark idempotency key as COMPLETED with associated order_id and lease fencing validation
        const updatedCount = await this.prisma.$executeRawUnsafe(
          `UPDATE iot_idempotency_keys
         SET status = 'COMPLETED', order_id = $1, updated_at = NOW()
         WHERE device_id = $2 AND request_id = $3 AND lease_token = $4 AND status = 'PROCESSING'`,
          targetCreatedOrderId ? BigInt(targetCreatedOrderId) : null,
          deviceId,
          requestId,
          leaseToken,
        );

        if (updatedCount === 0) {
          this.logger.warn(`[IoT Idempotency] Worker lease expired or fenced out before COMPLETED (requestId: ${requestId}, leaseToken: ${leaseToken})`);
        }

        processedRequests.set(reqKey, orderResult);

        return {
          success: true,
          message: 'Đã xử lý tín hiệu đặt hàng từ nút bấm IoT thành công!',
          data: orderResult,
        };
      } catch (orderErr: any) {
        const errRes = typeof orderErr?.getResponse === 'function' ? orderErr.getResponse() : null;
        const errCode = errRes?.errorCode || errRes?.code || orderErr?.errorCode;
        const isNoResidueRejection = [
          'ADDRESS_OUTSIDE_DELIVERY_AREA',
          'DELIVERY_ROUTE_NOT_FOUND',
          'STORE_COORDINATES_MISSING',
          'ADDRESS_COORDINATES_MISSING',
          'DELIVERY_ADDRESS_REQUIRED',
          'DELIVERY_DISTANCE_UNAVAILABLE',
          'STORE_SUBSCRIPTION_EXPIRED',
          'STORE_INACTIVE',
          'STORE_CUSTOMER_BLOCKED',
        ].includes(errCode);

        if (isNoResidueRejection) {
          // Spec requirement: When rejected by delivery eligibility or inactive/expired store, leave NO idempotency residue
          this.deviceCooldowns.delete(device.deviceId || rawDeviceId.toString());
          try {
            await this.prisma.$executeRawUnsafe(
              `DELETE FROM iot_idempotency_keys
             WHERE device_id = $1 AND request_id = $2 AND lease_token = $3`,
              deviceId,
              requestId,
              leaseToken,
            );
          } catch (delErr: any) {
            this.logger.error(`Failed to delete idempotency residue on delivery rejection: ${delErr.message}`);
          }
        } else {
          // Order creation failed: mark key as FAILED to unlock retry (checked against lease_token)
          this.logger.warn(`Order creation failed for requestId ${requestId}: ${orderErr.message}. Marking key as FAILED for retry.`);
          try {
            await this.prisma.$executeRawUnsafe(
              `UPDATE iot_idempotency_keys
             SET status = 'FAILED', updated_at = NOW()
             WHERE device_id = $1 AND request_id = $2 AND lease_token = $3 AND status = 'PROCESSING'`,
              deviceId,
              requestId,
              leaseToken,
            );
          } catch (updateErr: any) {
            this.logger.error(`Failed to update key status to FAILED: ${updateErr.message}`);
          }
        }

        // Emit real-time WebSocket + In-App/FCM notification so Mobile & Web notify the customer immediately
        try {
          const errMsg =
            (typeof errRes?.message === 'string' && errRes.message.trim()) ||
            orderErr?.message ||
            'Đặt hàng từ nút bấm thất bại.';
          const resolvedCode = String(errCode || 'IOT_ORDER_FAILED');
          const failPayload = {
            deviceId: device.deviceId || rawDeviceId.toString(),
            buttonName: device.buttonName || 'Smart Order Button',
            errorCode: resolvedCode,
            code: resolvedCode,
            message: errMsg,
            timestamp: new Date().toISOString(),
          };
          const gateway = this.ordersService['eventsGateway'];
          if (device.customerId && gateway) {
            gateway.emitToCustomer(device.customerId.toString(), 'ORDER_CREATION_FAILED', failPayload);
          }
          if (
            notifyStoreId &&
            gateway &&
            ['STORE_SUBSCRIPTION_EXPIRED', 'STORE_INACTIVE'].includes(resolvedCode)
          ) {
            gateway.emitToStore(notifyStoreId.toString(), 'ORDER_CREATION_FAILED', failPayload);
          }

          let customerUserId = device.customer?.userId;
          if (!customerUserId && device.customerId) {
            const cust = await this.prisma.customerProfile.findUnique({
              where: { customerId: BigInt(device.customerId) },
              select: { userId: true },
            });
            customerUserId = cust?.userId;
          }
          const notifSvc = this.ordersService['notificationsService'];
          if (customerUserId && notifSvc?.createAndDispatchNotification) {
            const title =
              resolvedCode === 'DELIVERY_ADDRESS_REQUIRED'
                ? 'Nút bấm thiếu địa chỉ giao hàng'
                : resolvedCode === 'ADDRESS_OUTSIDE_DELIVERY_AREA'
                  ? 'Địa chỉ giao hàng ngoài phạm vi 5 km'
                  : 'Đặt hàng từ nút bấm thất bại';
            await notifSvc
              .createAndDispatchNotification({
                userId: customerUserId,
                type: 'ORDER_CREATION_FAILED',
                title,
                body: errMsg,
                data: failPayload,
                idempotencyKey: `iot_err:${deviceId.toString()}:${requestId}`,
              })
              .catch(() => { });
          }
        } catch (notifyErr: any) {
          this.logger.warn(`Failed to dispatch IoT error notification: ${notifyErr?.message || notifyErr}`);
        }

        throw orderErr;
      }
    } finally {
      this.inFlightRequests.delete(reqKey);
    }
  }

  async handleTelemetry(device: any, body: any) {
    const { battery = 100, rssi = -50, voltage, ipAddress, firmwareVersion } = body;
    const cleanIp = typeof ipAddress === 'string' && ipAddress.trim() ? ipAddress.trim().slice(0, 64) : undefined;
    const cleanFw =
      typeof firmwareVersion === 'string' && firmwareVersion.trim()
        ? firmwareVersion.trim().slice(0, 100)
        : undefined;

    await this.checkAndDispatchDeviceAlerts(device, {
      battery,
      voltage,
      eventType: 'TELEMETRY',
      rssi,
      ipAddress: cleanIp,
      firmwareVersion: cleanFw,
    });

    const telemetryPayload = {
      deviceId: device.deviceId,
      battery,
      voltage: voltage !== undefined ? Number(voltage) : undefined,
      rssi,
      ...(cleanIp ? { ipAddress: cleanIp } : {}),
      ...(cleanFw ? { firmwareVersion: cleanFw } : {}),
      timestamp: new Date(),
    };
    const gw = this.ordersService?.['eventsGateway'];
    if (gw) {
      if (device?.storeId) {
        gw.emitToStore?.(device.storeId.toString(), 'DEVICE_TELEMETRY', telemetryPayload);
      }
      if (device?.customerId) {
        gw.emitToCustomer?.(device.customerId.toString(), 'DEVICE_TELEMETRY', telemetryPayload);
      }
    }

    return {
      success: true,
      message: 'Ghi nhận thông số telemetry thành công',
      data: telemetryPayload,
    };
  }

  /**
   * Helper phát hiện cảnh báo lỗi phần cứng & pin yếu (< 20%)
   * Tự động phát WebSocket DEVICE_FAULT_ALERT tới Admin/Store/Customer
   * và ghi record vào Notification database.
   */
  async checkAndDispatchDeviceAlerts(
    device: any,
    info: {
      battery?: number;
      voltage?: number;
      eventType?: string;
      faultCode?: string;
      rssi?: number;
      pressCount?: number;
      ipAddress?: string;
      firmwareVersion?: string;
    },
  ) {
    try {
      const numBattery = info.battery !== undefined ? Number(info.battery) : 100;

      // 1. Cập nhật batteryLevel, ipAddress & firmwareVersion trên iot_button
      if (device?.buttonId) {
        const updateData: Record<string, any> = {};
        if (info.battery !== undefined) updateData.batteryLevel = numBattery;
        if (info.ipAddress) updateData.ipAddress = info.ipAddress;
        if (info.firmwareVersion) updateData.firmwareVersion = info.firmwareVersion;
        if (Object.keys(updateData).length > 0) {
          await this.prisma.ioTButton.update({
            where: { buttonId: BigInt(device.buttonId) },
            data: updateData,
          }).catch(() => { });
        }
      }

      const isLowBattery = numBattery > 0 && numBattery < 20;
      const isFaultEvent =
        ['BUTTON_STUCK', 'HARDWARE_FAULT', 'CHILD_SPAM_DETECTED'].includes(info.eventType || '') ||
        Boolean(info.faultCode);

      if (!isLowBattery && !isFaultEvent) {
        return;
      }

      const faultType = isLowBattery ? 'LOW_BATTERY' : (info.faultCode || info.eventType || 'UNKNOWN_FAULT');
      const alertData = {
        deviceId: device?.deviceId || String(device?.buttonId || ''),
        batteryLevel: numBattery,
        rssi: Number(info.rssi || -50),
        pressCount: Number(info.pressCount || 1),
        faultType,
        occurredAt: new Date(),
      };

      // Realtime WebSocket broadcast
      const gateway = this.ordersService['eventsGateway'];
      if (gateway) {
        if (typeof gateway.emitToAdmin === 'function') {
          gateway.emitToAdmin('DEVICE_FAULT_ALERT', alertData);
        }
        if (typeof gateway.emitToSystemStaff === 'function') {
          gateway.emitToSystemStaff('DEVICE_FAULT_ALERT', alertData);
        }
        if (typeof gateway.emitToHardwareOps === 'function') {
          gateway.emitToHardwareOps('DEVICE_FAULT_ALERT', alertData);
        }
        if (device?.storeId && typeof gateway.emitToStore === 'function') {
          gateway.emitToStore(device.storeId.toString(), 'DEVICE_FAULT_ALERT', alertData);
        }
        if (device?.customerId && typeof gateway.emitToCustomer === 'function') {
          gateway.emitToCustomer(device.customerId.toString(), 'DEVICE_FAULT_ALERT', alertData);
        }
      }

      const notifTitle = isLowBattery
        ? `[Cảnh báo] Nút bấm ${device.buttonCode || device.deviceId} pin yếu (${numBattery}%)`
        : `[Cảnh báo sự cố] Nút bấm ${device.buttonCode || device.deviceId}: ${faultType}`;
      const bucket = Math.floor(Date.now() / 300000);
      const dispatchNotif = async (userId: bigint | number | string, scope: string, bodyText: string) => {
        const payload = {
          userId: BigInt(userId),
          type: faultType,
          title: notifTitle,
          body: bodyText,
          data: {
            ...alertData,
            type: 'DEVICE_FAULT_ALERT',
            faultType,
          },
          idempotencyKey: `alert:${device.deviceId || device.buttonId}:${faultType}:${scope}:${bucket}`,
        };
        if (typeof this.notificationsService?.createAndDispatchNotification === 'function') {
          await this.notificationsService.createAndDispatchNotification(payload).catch(() => {});
        } else {
          await this.prisma.notification.create({ data: payload }).catch(() => {});
        }
      };

      // Persist In-App Notification + dispatch FCM Push to Store Owner
      if (device?.storeId) {
        const store = await this.prisma.store.findUnique({
          where: { storeId: BigInt(device.storeId) },
          select: { ownerUserId: true, name: true },
        });

        if (store?.ownerUserId) {
          const storeBody = isLowBattery
            ? `Nút bấm tại cửa hàng ${store.name || ''} sắp hết pin (${numBattery}% < 20%). Vui lòng kiểm tra sạc hoặc gửi bảo hành.`
            : `Phát hiện sự cố trên nút bấm: ${faultType}. Vui lòng kiểm tra tình trạng thiết bị.`;
          await dispatchNotif(store.ownerUserId, 'store', storeBody);
        }
      }

      // Persist In-App Notification + dispatch FCM Push to bound Customer (when device is claimed)
      if (device?.customerId) {
        const existingCustomerUserId = device?.customer?.userId;
        const customerUserId = existingCustomerUserId
          ? existingCustomerUserId
          : (
              await this.prisma.customerProfile
                ?.findUnique?.({
                  where: { customerId: BigInt(device.customerId) },
                  select: { userId: true },
                })
                .catch(() => null)
            )?.userId;
        if (customerUserId) {
          const customerBody = isLowBattery
            ? `Nút bấm ${device.buttonCode || device.deviceId} của bạn sắp hết pin (${numBattery}%). Vui lòng kiểm tra sạc thiết bị.`
            : `Thiết bị ${device.buttonCode || device.deviceId} vừa gửi cảnh báo sự cố (${faultType}). Vui lòng kiểm tra nút bấm.`;
          await dispatchNotif(customerUserId, 'customer', customerBody);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Lỗi khi xử lý cảnh báo thiết bị IoT: ${err.message}`);
    }
  }

  private mapProductForHardware(product: any, defaultQty = 1) {
    const inv = product?.inventory;
    const onHand = Number(inv?.quantityOnHand ?? 0);
    const reserved = Number(inv?.reservedQuantity ?? 0);
    const stockQuantity = inv ? Math.max(0, onHand - reserved) : 0;
    const isAvailable = product?.status === 'ACTIVE' && (!inv || stockQuantity > 0);
    return {
      productId: product.productId.toString(),
      productCode: product.productCode || null,
      productName: product.productName,
      quantity: defaultQty,
      basePrice: Number(product.basePrice || 0),
      stock: inv ? stockQuantity : 99,
      stockQuantity: inv ? stockQuantity : 99,
      inStock: isAvailable,
      isAvailable,
    };
  }

  async getConfig(device: any) {
    const button = await this.prisma.ioTButton.findUnique({
      where: { buttonId: device.buttonId },
      include: {
        store: true,
        activeStore: true,
        address: true,
        customer: {
          include: {
            user: true,
            addresses: {
              orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
            },
          },
        },
        buttonProducts: { include: { product: { include: { inventory: true } } } },
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
          include: {
            store: true,
            product: { include: { inventory: true } },
          },
        },
      },
    });

    const refCoords =
      toValidCoordinates(button?.address?.latitude, button?.address?.longitude) ||
      (button?.customer?.addresses || [])
        .map((a: any) => toValidCoordinates(a?.latitude, a?.longitude))
        .find((c: any) => c !== null) ||
      toValidCoordinates(button?.store?.latitude, button?.store?.longitude);

    const now = new Date();
    const candidateStores =
      typeof (this.prisma as any).store?.findMany === 'function'
        ? await (this.prisma as any).store.findMany({
          where: {
            status: 'ACTIVE',
            subscriptions: {
              some: {
                status: 'ACTIVE',
                startDate: { lte: now },
                endDate: { gte: now },
              },
            },
          },
          select: {
            storeId: true,
            code: true,
            name: true,
            status: true,
            latitude: true,
            longitude: true,
            products: {
              where: { status: 'ACTIVE' },
              orderBy: { productId: 'asc' },
              take: 9,
              select: {
                productId: true,
                productCode: true,
                productName: true,
                status: true,
                basePrice: true,
                inventory: {
                  select: {
                    quantityOnHand: true,
                    reservedQuantity: true,
                  },
                },
              },
            },
          },
          orderBy: { storeId: 'asc' },
        })
        : [];

    const radiusMeters = 5000;
    const maxStores = 9;
    const maxProductsPerStore = 9;
    let nearbyStores: Array<{ store: any; distanceMeters: number | null }> = [];
    if (refCoords && Array.isArray(candidateStores) && candidateStores.length > 0) {
      nearbyStores = candidateStores
        .map((s: any) => {
          const sCoords = toValidCoordinates(s.latitude, s.longitude);
          if (!sCoords) return null;
          const dist = calculateHaversineDistanceMeters(
            refCoords.latitude,
            refCoords.longitude,
            sCoords.latitude,
            sCoords.longitude,
          );
          return dist <= radiusMeters ? { store: s, distanceMeters: dist } : null;
        })
        .filter(Boolean)
        .sort((a: any, b: any) => (a.distanceMeters ?? 0) - (b.distanceMeters ?? 0))
        .slice(0, maxStores) as Array<{ store: any; distanceMeters: number | null }>;
    } else if (Array.isArray(candidateStores) && candidateStores.length > 0) {
      nearbyStores = candidateStores.slice(0, maxStores).map((s: any) => ({ store: s, distanceMeters: null }));
    }

    if (nearbyStores.length === 0 && button?.store) {
      nearbyStores = [{ store: { ...button.store, products: (button.buttonProducts || []).map((bp: any) => bp.product).filter(Boolean) }, distanceMeters: 0 }];
    }

    const storesPayload = nearbyStores.map(({ store: s, distanceMeters }) => ({
      storeId: s.storeId.toString(),
      id: s.storeId.toString(),
      code: s.code || null,
      name: s.name,
      distanceMeters,
      products: (s.products || []).slice(0, maxProductsPerStore).map((p: any) => this.mapProductForHardware(p)),
    }));

    const storeNameById = new Map<string, string>();
    if (button?.store?.storeId && button.store.name) {
      storeNameById.set(button.store.storeId.toString(), button.store.name);
    }
    if (button?.activeStore?.storeId && button.activeStore.name) {
      storeNameById.set(button.activeStore.storeId.toString(), button.activeStore.name);
    }
    for (const st of storesPayload) {
      if (st.storeId && st.name) {
        storeNameById.set(st.storeId, st.name);
      }
    }

    const storeIdSet = new Set(storesPayload.map((s) => s.storeId));
    const preferredActiveStoreId = button?.activeStoreId?.toString() || button?.storeId?.toString() || null;
    const activeStoreId =
      preferredActiveStoreId && storeIdSet.has(preferredActiveStoreId)
        ? preferredActiveStoreId
        : storesPayload[0]?.storeId ?? preferredActiveStoreId;

    const rawKeymaps = Array.isArray((button as any)?.buttonKeymaps) ? (button as any).buttonKeymaps.slice(0, 9) : [];
    const keymapPayload =
      rawKeymaps.length > 0
        ? rawKeymaps.map((km: any) => {
          const mappedProd = km.product ? this.mapProductForHardware(km.product, km.quantity) : null;
          const storeIsActive = km.store ? km.store.status === 'ACTIVE' : true;
          const kmStoreIdStr = km.storeId.toString();
          return {
            key: km.keyCode,
            storeId: kmStoreIdStr,
            storeName: km.store?.name || storeNameById.get(kmStoreIdStr) || button?.store?.name || '',
            productId: km.productId.toString(),
            qty: km.quantity,
            label: km.label || km.product?.productName || '',
            enabled: Boolean(km.enabled) && storeIsActive && Boolean(mappedProd?.isAvailable),
          };
        })
        : (button?.buttonProducts || []).slice(0, 9).map((bp: any, idx: number) => {
          const mappedProd = bp.product ? this.mapProductForHardware(bp.product, bp.quantity) : null;
          const legacyStoreIdStr = (button?.storeId ?? device?.storeId ?? 0n).toString();
          return {
            key: String(idx + 1),
            storeId: legacyStoreIdStr,
            storeName: button?.activeStore?.name || button?.store?.name || storeNameById.get(legacyStoreIdStr) || '',
            productId: bp.productId.toString(),
            qty: bp.quantity,
            label: bp.product?.productName || '',
            enabled: Boolean(mappedProd?.isAvailable),
          };
        });

    return {
      success: true,
      data: {
        buttonId: button?.buttonId.toString(),
        deviceId: button?.deviceId,
        buttonCode: button?.buttonCode,
        buttonName: button?.buttonName,
        status: button?.status,
        storeName: button?.activeStore?.name || button?.store?.name,
        activeStoreId,
        cancelWindowSeconds: Number(button?.cancelWindowSeconds ?? device?.cancelWindowSeconds ?? 120),
        radiusMeters,
        stores: storesPayload,
        keymap: keymapPayload,
        products: (button?.buttonProducts || []).map((bp: any) =>
          bp.product
            ? this.mapProductForHardware(bp.product, bp.quantity)
            : { productId: bp.productId.toString(), quantity: bp.quantity },
        ),
      },
    };
  }

  /**
   * Synchronize activeStoreId and/or per-key product/quantity updates initiated directly on the hardware Kit
   * (via PATCH /api/v1/iot/config or HEARTBEAT activeStoreId), then broadcast `device:configured`.
   */
  async syncConfigFromDevice(device: any, body: UpdateIotConfigDto) {
    const rawButtonId = device?.buttonId;
    if (!rawButtonId) {
      throw new BadRequestException('Thiết bị không xác định hợp lệ (Thiếu buttonId)');
    }
    const buttonId = BigInt(rawButtonId);

    const button = await this.prisma.ioTButton.findUnique({
      where: { buttonId },
      include: {
        store: true,
        activeStore: true,
        address: true,
        customer: {
          include: {
            addresses: {
              orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
            },
          },
        },
        buttonProducts: true,
        buttonKeymaps: {
          orderBy: { keyCode: 'asc' },
        },
      },
    });

    if (!button) {
      throw new NotFoundException('Không tìm thấy thiết bị');
    }

    const requestedSlots = Array.isArray(body?.keymap) ? [...body.keymap] : [];
    if (body?.keyCode) {
      requestedSlots.push({
        keyCode: String(body.keyCode).trim(),
        ...(body.storeId != null ? { storeId: body.storeId } : {}),
        ...(body.productId != null ? { productId: body.productId } : {}),
        ...(body.quantity != null ? { quantity: body.quantity } : {}),
      });
    } else if (body?.quantity != null || body?.productId != null) {
      throw new BadRequestException('Vui lòng gửi kèm keyCode ("1"-"9") khi cập nhật sản phẩm hoặc số lượng phím');
    }

    if (body?.activeStoreId == null && requestedSlots.length === 0) {
      return this.getConfig(device);
    }

    const refCoords =
      toValidCoordinates(button?.address?.latitude, button?.address?.longitude) ||
      (button?.customer?.addresses || [])
        .map((a: any) => toValidCoordinates(a?.latitude, a?.longitude))
        .find((c: any) => c !== null) ||
      toValidCoordinates(button?.store?.latitude, button?.store?.longitude);

    const existingKeymaps = new Map<string, any>();
    for (const km of (button as any).buttonKeymaps || []) {
      existingKeymaps.set(String(km.keyCode), km);
    }

    const parsedActiveStoreId =
      body?.activeStoreId != null ? BigInt(String(body.activeStoreId).trim()) : undefined;

    const storeIdsToVerify = new Set<bigint>();
    if (parsedActiveStoreId !== undefined) {
      storeIdsToVerify.add(parsedActiveStoreId);
    }
    for (const slot of requestedSlots) {
      const existing = existingKeymaps.get(String(slot.keyCode).trim());
      const resolvedStoreIdRaw = slot.storeId ?? existing?.storeId ?? parsedActiveStoreId ?? button.activeStoreId ?? button.storeId;
      if (resolvedStoreIdRaw == null) {
        throw new BadRequestException(`Thiếu storeId cho phím ${slot.keyCode}`);
      }
      storeIdsToVerify.add(BigInt(String(resolvedStoreIdRaw).trim()));
    }

    const now = new Date();
    for (const sId of storeIdsToVerify) {
      if (typeof (this.prisma as any).store?.findUnique !== 'function') continue;
      const store = await (this.prisma as any).store.findUnique({
        where: { storeId: sId },
        include: {
          subscriptions: {
            where: {
              status: 'ACTIVE',
              startDate: { lte: now },
              endDate: { gte: now },
            },
            take: 1,
          },
        },
      });
      if (!store || store.status !== 'ACTIVE') {
        throw new BadRequestException({
          errorCode: 'STORE_INACTIVE',
          code: 'STORE_INACTIVE',
          message: `Cửa hàng #${sId.toString()} không tồn tại hoặc đang ngừng hoạt động`,
        });
      }
      if (Array.isArray(store.subscriptions) && store.subscriptions.length === 0) {
        throw new BadRequestException({
          errorCode: 'STORE_SUBSCRIPTION_EXPIRED',
          code: 'STORE_SUBSCRIPTION_EXPIRED',
          message: `Cửa hàng ${store.name || '#' + sId.toString()} hiện chưa có gói thuê gian hàng hoạt động`,
        });
      }
      if (refCoords) {
        const sCoords = toValidCoordinates(store.latitude, store.longitude);
        if (sCoords) {
          const dist = calculateHaversineDistanceMeters(
            refCoords.latitude,
            refCoords.longitude,
            sCoords.latitude,
            sCoords.longitude,
          );
          if (dist > 5000) {
            throw new BadRequestException({
              errorCode: 'STORE_OUT_OF_RANGE',
              code: 'STORE_OUT_OF_RANGE',
              message: `Cửa hàng ${store.name || '#' + sId.toString()} nằm ngoài bán kính phục vụ 5 km`,
            });
          }
        }
      }
    }

    const resolvedSlots: Array<{
      keyCode: string;
      storeId: bigint;
      productId: bigint;
      quantity: number;
      label: string;
      enabled: boolean;
    }> = [];

    for (const slot of requestedSlots) {
      const keyCode = String(slot.keyCode).trim();
      if (!/^[1-9]$/.test(keyCode)) {
        throw new BadRequestException('keyCode chỉ chấp nhận phím từ "1" đến "9"');
      }
      const existing = existingKeymaps.get(keyCode);
      const slotStoreId = BigInt(
        String(slot.storeId ?? existing?.storeId ?? parsedActiveStoreId ?? button.activeStoreId ?? button.storeId).trim(),
      );
      const rawProductId = slot.productId ?? existing?.productId ?? button.buttonProducts?.[0]?.productId;
      if (rawProductId == null) {
        throw new BadRequestException(`Phím ${keyCode} chưa được gán sản phẩm, vui lòng gửi kèm productId`);
      }
      const slotProductId = BigInt(String(rawProductId).trim());

      let productName = existing?.label || '';
      if (typeof (this.prisma as any).product?.findFirst === 'function') {
        const product = await (this.prisma as any).product.findFirst({
          where: {
            productId: slotProductId,
            storeId: slotStoreId,
            status: 'ACTIVE',
          },
          select: { productId: true, productName: true, status: true },
        });
        if (!product) {
          throw new BadRequestException({
            errorCode: 'PRODUCT_UNAVAILABLE',
            code: 'PRODUCT_UNAVAILABLE',
            message: `Sản phẩm #${slotProductId.toString()} không thuộc cửa hàng #${slotStoreId.toString()} hoặc đã ngừng bán`,
          });
        }
        productName = product.productName || productName;
      }

      const slotQty = Number(slot.quantity ?? existing?.quantity ?? 1);
      if (!Number.isInteger(slotQty) || slotQty < 1 || slotQty > 99) {
        throw new BadRequestException('Số lượng mỗi phím phải là số nguyên từ 1 đến 99');
      }

      resolvedSlots.push({
        keyCode,
        storeId: slotStoreId,
        productId: slotProductId,
        quantity: slotQty,
        label: String(slot.label ?? productName ?? '').slice(0, 64),
        enabled: slot.enabled !== undefined ? Boolean(slot.enabled) : (existing?.enabled ?? true),
      });
    }

    await this.prisma.$transaction(async (tx: any) => {
      if (parsedActiveStoreId !== undefined && tx.ioTButton?.update) {
        await tx.ioTButton.update({
          where: { buttonId },
          data: { activeStoreId: parsedActiveStoreId },
        });
      }

      for (const slot of resolvedSlots) {
        if (!tx.buttonKeymap) continue;
        if (typeof tx.buttonKeymap.upsert === 'function') {
          await tx.buttonKeymap.upsert({
            where: {
              buttonId_keyCode: {
                buttonId,
                keyCode: slot.keyCode,
              },
            },
            update: {
              storeId: slot.storeId,
              productId: slot.productId,
              quantity: slot.quantity,
              label: slot.label || null,
              enabled: slot.enabled,
            },
            create: {
              buttonId,
              keyCode: slot.keyCode,
              storeId: slot.storeId,
              productId: slot.productId,
              quantity: slot.quantity,
              label: slot.label || null,
              enabled: slot.enabled,
            },
          });
        } else if (typeof tx.buttonKeymap.findUnique === 'function') {
          const current = await tx.buttonKeymap.findUnique({
            where: { buttonId_keyCode: { buttonId, keyCode: slot.keyCode } },
          });
          if (current) {
            await tx.buttonKeymap.update({
              where: { buttonId_keyCode: { buttonId, keyCode: slot.keyCode } },
              data: {
                storeId: slot.storeId,
                productId: slot.productId,
                quantity: slot.quantity,
                label: slot.label || null,
                enabled: slot.enabled,
              },
            });
          } else {
            await tx.buttonKeymap.create({
              data: {
                buttonId,
                keyCode: slot.keyCode,
                storeId: slot.storeId,
                productId: slot.productId,
                quantity: slot.quantity,
                label: slot.label || null,
                enabled: slot.enabled,
              },
            });
          }
        }
      }
    });

    await Promise.resolve(this.cacheService?.invalidatePrefix?.('devices:')).catch(() => { });

    const updatedConfig = await this.getConfig(device);
    const resolvedActiveStoreId = updatedConfig?.data?.activeStoreId || parsedActiveStoreId?.toString() || button.storeId?.toString() || null;

    const eventPayload = {
      deviceId: button.deviceId,
      buttonId: button.buttonId.toString(),
      storeId: button.storeId ? button.storeId.toString() : null,
      activeStoreId: resolvedActiveStoreId,
      keymap: updatedConfig?.data?.keymap || [],
      updatedFromDevice: true,
      timestamp: new Date().toISOString(),
    };

    const gateway = this.ordersService?.['eventsGateway'];
    if (gateway) {
      const targetCustomerId = button.customerId ? button.customerId.toString() : null;
      if (typeof gateway.emitDeviceEvent === 'function') {
        gateway.emitDeviceEvent(button.storeId ? button.storeId.toString() : null, targetCustomerId, 'device:configured', eventPayload);
        if (resolvedActiveStoreId && resolvedActiveStoreId !== button.storeId?.toString()) {
          gateway.emitToStore?.(resolvedActiveStoreId, 'device:configured', eventPayload);
        }
      } else {
        if (button.storeId) {
          gateway.emitToStore?.(button.storeId.toString(), 'device:configured', eventPayload);
        }
        if (resolvedActiveStoreId && resolvedActiveStoreId !== button.storeId?.toString()) {
          gateway.emitToStore?.(resolvedActiveStoreId, 'device:configured', eventPayload);
        }
        if (targetCustomerId) {
          gateway.emitToCustomer?.(targetCustomerId, 'device:configured', eventPayload);
        }
      }
      gateway.emitToHardwareOps?.('device:configured', eventPayload);
    }

    return {
      success: true,
      message: 'Đã đồng bộ cấu hình thiết bị từ nút bấm thành công!',
      data: updatedConfig.data,
    };
  }
}
