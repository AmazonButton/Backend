import { createHash } from 'crypto';
import { StoreWalletService } from '../store-wallet/store-wallet.service';
import { MIN_ORDER_TOTAL_VND } from './orders.constants';
export { MIN_ORDER_TOTAL_VND } from './orders.constants';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  Inject,
  Optional,
  Logger,
  forwardRef,
} from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersRepository } from './orders.repository';
import { CryptoService } from '../security/crypto.service';
import { EventsGateway } from '../websocket/events.gateway';
import { toOrderResponseDto } from './dto/order-response.dto';

import { ALLOWED_ORDER_TRANSITIONS } from './dto/update-order-status.dto';
import { DeliverOrderDto } from './dto/deliver-order.dto';
import { DeliveryFailureDto } from './dto/delivery-failure.dto';
import { DriverOrdersQueryDto } from './dto/driver-orders-query.dto';
import { CreateStorefrontOrderDto } from './dto/create-storefront-order.dto';
import { SimulateButtonPressDto } from './dto/simulate-button-press.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { OrderTimelineResponseDto } from './dto/order-timeline-response.dto';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { ObjectStorageService } from '../media/object-storage.service';
import { DeliveryEligibilityService, VerifiedDeliverySnapshot } from './delivery-eligibility.service';
import { DeliveryQuoteDto } from './dto/delivery-quote.dto';
import { QuickReorderDto } from './dto/quick-reorder.dto';
import { PaymentRefundsService } from '../payments/payment-refunds.service';
import { PaymentsService } from '../payments/payments.service';
import { parseKeypadActionString } from '../iot/dto/iot-event.dto';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(OrdersRepository) private readonly ordersRepo: OrdersRepository,
    @Optional() @Inject(CryptoService) private readonly crypto?: CryptoService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
    @Optional() @Inject(StoreWalletService) private readonly storeWalletService?: StoreWalletService,
    @Optional() @Inject(NotificationsService) private readonly notificationsService?: NotificationsService,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(ObjectStorageService) private readonly objectStorageService?: ObjectStorageService,
    @Optional() @Inject(DeliveryEligibilityService) private readonly deliveryEligibilityService?: DeliveryEligibilityService,
    @Optional() @Inject(forwardRef(() => PaymentRefundsService)) private readonly paymentRefundsService?: PaymentRefundsService,
    @Optional() @Inject(forwardRef(() => PaymentsService)) private readonly paymentsService?: PaymentsService,
  ) { }

  private async invalidateDashboardCaches(storeId?: string | number | bigint, customerUserId?: string | number | bigint) {
    if (!this.cacheService || typeof this.cacheService.invalidatePrefix !== 'function') return;
    try {
      const storeIdStr = storeId ? storeId.toString() : '';
      const customerUserIdStr = customerUserId ? customerUserId.toString() : '';
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('orders:list:'),
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidatePrefix('admin:revenue:'),
        this.cacheService.invalidatePrefix('admin:growth:'),
        this.cacheService.invalidatePrefix('admin:operations'),
        this.cacheService.invalidatePrefix('admin:stores-leaderboard:'),
      ];
      if (storeIdStr) {
        promises.push(this.cacheService.invalidatePrefix(`dash:store:${storeIdStr}:`));
        promises.push(this.cacheService.invalidatePrefix(`staff:dashboard:store:${storeIdStr}:`));
      }
      if (customerUserIdStr) {
        promises.push(this.cacheService.invalidateKey(`customer:dashboard:${customerUserIdStr}`));
        promises.push(this.cacheService.invalidatePrefix(`customer:orders:${customerUserIdStr}:`));
      }
      await Promise.all(promises);
    } catch (err: any) {
      this.logger.warn(`Failed to invalidate dashboard cache on order change: ${err.message}`);
    }
  }

  private async assertButtonStoreAndCustomerEligible(button: any, requestId?: string): Promise<void> {
    if (!button?.storeId) return;
    const storeId = BigInt(button.storeId);

    if (
      button.customerId &&
      typeof this.ordersRepo.assertCustomerNotBlockedByStore === 'function'
    ) {
      await this.ordersRepo.assertCustomerNotBlockedByStore(storeId, BigInt(button.customerId));
    }

    if (typeof this.ordersRepo.checkStoreEligibleForOrders === 'function') {
      const eligibility = await this.ordersRepo.checkStoreEligibleForOrders(storeId);
      if (!eligibility.eligible) {
        const customerUserId = button.customer?.userId || (button.customer as any)?.user?.userId || null;
        if (typeof this.ordersRepo.createStoreSubscriptionRejectedNotifications === 'function') {
          await this.ordersRepo
            .createStoreSubscriptionRejectedNotifications({
              customerUserId: customerUserId ? BigInt(customerUserId) : null,
              ownerUserId: eligibility.ownerUserId ? BigInt(eligibility.ownerUserId) : null,
              storeId,
              storeName: eligibility.storeName || button.store?.name,
              buttonCode: button.buttonCode || button.deviceId,
              buttonName: button.buttonName,
              reasonCode: eligibility.reasonCode || 'STORE_SUBSCRIPTION_EXPIRED',
              requestId,
            })
            .catch((notifErr) => {
              this.logger.warn(
                `Failed to dispatch store subscription rejection notification: ${notifErr?.message || notifErr}`,
              );
            });
        }

        const isExpired = eligibility.reasonCode === 'STORE_SUBSCRIPTION_EXPIRED';
        const failMsg = isExpired
          ? 'Cửa hàng hiện đang tạm ngưng nhận đơn do gói dịch vụ đã hết hạn'
          : 'Cửa hàng hiện không hoạt động';
        const failPayload = {
          deviceId: button.deviceId,
          buttonName: button.buttonName || 'Smart Order Button',
          errorCode: eligibility.reasonCode || 'STORE_SUBSCRIPTION_EXPIRED',
          code: eligibility.reasonCode || 'STORE_SUBSCRIPTION_EXPIRED',
          message: failMsg,
          timestamp: new Date().toISOString(),
        };
        if (button.customerId) {
          this.eventsGateway?.emitToCustomer?.(button.customerId.toString(), 'ORDER_CREATION_FAILED', failPayload);
        }
        this.eventsGateway?.emitToStore?.(storeId.toString(), 'ORDER_CREATION_FAILED', failPayload);
        throw new BadRequestException({
          success: false,
          errorCode: eligibility.reasonCode || 'STORE_SUBSCRIPTION_EXPIRED',
          code: eligibility.reasonCode || 'STORE_SUBSCRIPTION_EXPIRED',
          message: failMsg,
        });
      }
    }
  }

  private async resolveEffectiveButtonForEvent(button: any, eventPayload: any): Promise<{ effectiveButton: any; isKeypadOverride: boolean }> {
    const parsedAction = parseKeypadActionString(eventPayload?.action);
    const resolvedKeyCodeInput = eventPayload?.keyCode ?? parsedAction?.keyCode;
    const resolvedQtyInput = eventPayload?.quantity ?? parsedAction?.quantity;

    const isKeypadOrder =
      eventPayload?.eventType === 'KEYPAD_ORDER' ||
      eventPayload?.storeId != null ||
      eventPayload?.productId != null ||
      resolvedKeyCodeInput != null ||
      parsedAction != null;

    const hasLegacyProducts = Array.isArray(button.buttonProducts) && button.buttonProducts.length > 0;
    const keymaps: any[] = Array.isArray(button.buttonKeymaps) ? button.buttonKeymaps : [];
    const fallbackEnabledKeymap =
      !isKeypadOrder && !hasLegacyProducts && keymaps.length > 0
        ? keymaps.find((km: any) => km.enabled !== false) || keymaps[0]
        : undefined;

    if (!isKeypadOrder && !fallbackEnabledKeymap) {
      return { effectiveButton: button, isKeypadOverride: false };
    }

    const keyCodeStr =
      resolvedKeyCodeInput != null
        ? String(resolvedKeyCodeInput).trim()
        : fallbackEnabledKeymap?.keyCode
          ? String(fallbackEnabledKeymap.keyCode)
          : undefined;
    if (keyCodeStr !== undefined && !/^[1-9]$/.test(keyCodeStr)) {
      throw new BadRequestException('Mã phím (keyCode) phải từ "1" đến "9"');
    }

    const matchedKm =
      fallbackEnabledKeymap ||
      (keyCodeStr ? keymaps.find((km: any) => String(km.keyCode) === keyCodeStr) : undefined);

    let targetStoreId: bigint;
    if (eventPayload?.storeId != null) {
      try {
        targetStoreId = BigInt(String(eventPayload.storeId).trim());
        if (targetStoreId <= 0n) throw new Error('non-positive');
      } catch {
        throw new BadRequestException('Mã cửa hàng (storeId) không hợp lệ');
      }
    } else if (matchedKm?.storeId != null) {
      targetStoreId = BigInt(matchedKm.storeId);
    } else if (button.activeStoreId != null) {
      targetStoreId = BigInt(button.activeStoreId);
    } else {
      targetStoreId = BigInt(button.storeId);
    }

    let targetStore: any = null;
    if (button.store && BigInt(button.store.storeId) === targetStoreId) {
      targetStore = button.store;
    } else if (matchedKm?.store && BigInt(matchedKm.store.storeId) === targetStoreId) {
      targetStore = matchedKm.store;
    } else if (typeof this.ordersRepo.findStoreBasicById === 'function') {
      targetStore = await this.ordersRepo.findStoreBasicById(targetStoreId);
    }

    if (!targetStore || targetStore.status !== 'ACTIVE') {
      throw new BadRequestException({
        errorCode: 'STORE_INACTIVE',
        code: 'STORE_INACTIVE',
        message: 'Cửa hàng hiện không hoạt động',
      });
    }

    let resolvedProduct: any = null;
    if (eventPayload?.productId != null) {
      let targetProductId: bigint;
      try {
        targetProductId = BigInt(String(eventPayload.productId).trim());
        if (targetProductId <= 0n) throw new Error('non-positive');
      } catch {
        throw new BadRequestException('Mã sản phẩm (productId) không hợp lệ');
      }

      if (
        matchedKm?.product &&
        BigInt(matchedKm.storeId) === targetStoreId &&
        BigInt(matchedKm.productId) === targetProductId &&
        matchedKm.product.status === 'ACTIVE'
      ) {
        resolvedProduct = matchedKm.product;
      } else if (typeof this.ordersRepo.findActiveProductInStore === 'function') {
        resolvedProduct = await this.ordersRepo.findActiveProductInStore(targetProductId, targetStoreId);
      } else {
        const legacyMatch = (button.buttonProducts || []).find(
          (bp: any) => BigInt(bp.productId) === targetProductId && BigInt(button.storeId) === targetStoreId,
        );
        resolvedProduct = legacyMatch?.product || null;
      }

      if (!resolvedProduct || resolvedProduct.status !== 'ACTIVE') {
        throw new BadRequestException({
          errorCode: 'PRODUCT_UNAVAILABLE',
          code: 'PRODUCT_UNAVAILABLE',
          message: 'Sản phẩm không tồn tại, đã ngừng bán hoặc không thuộc cửa hàng đã chọn',
        });
      }
    } else if (matchedKm) {
      if (matchedKm.enabled === false) {
        throw new BadRequestException({
          errorCode: 'KEYMAP_DISABLED',
          code: 'KEYMAP_DISABLED',
          message: 'Phím bấm này hiện đang tắt',
        });
      }
      if (matchedKm.product && matchedKm.product.status === 'ACTIVE' && BigInt(matchedKm.storeId) === targetStoreId) {
        resolvedProduct = matchedKm.product;
      } else if (typeof this.ordersRepo.findActiveProductInStore === 'function') {
        resolvedProduct = await this.ordersRepo.findActiveProductInStore(BigInt(matchedKm.productId), targetStoreId);
      }
      if (!resolvedProduct || resolvedProduct.status !== 'ACTIVE') {
        throw new BadRequestException({
          errorCode: 'PRODUCT_UNAVAILABLE',
          code: 'PRODUCT_UNAVAILABLE',
          message: 'Sản phẩm gắn trên phím hiện không khả dụng',
        });
      }
    } else if (button.buttonProducts?.length > 0 && BigInt(button.storeId) === targetStoreId) {
      resolvedProduct = button.buttonProducts[0].product || { productId: button.buttonProducts[0].productId, status: 'ACTIVE' };
    } else {
      throw new BadRequestException('Nút bấm chưa được cấu hình sản phẩm đặt hàng cho phím này');
    }

    let resolvedQuantity = Number(matchedKm?.quantity ?? button.buttonProducts?.[0]?.quantity ?? 1);
    if (resolvedQtyInput !== undefined && resolvedQtyInput !== null) {
      const parsedQty = Number(resolvedQtyInput);
      if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 99) {
        throw new BadRequestException('Số lượng đặt hàng phải là số nguyên từ 1 đến 99');
      }
      resolvedQuantity = parsedQty;
    }

    const effectiveButton = {
      ...button,
      storeId: targetStoreId,
      store: targetStore,
      buttonProducts: [
        {
          productId: BigInt(resolvedProduct.productId),
          quantity: resolvedQuantity,
          product: resolvedProduct,
        },
      ],
      _keypadSync: {
        storeId: targetStoreId,
        productId: BigInt(resolvedProduct.productId),
        quantity: resolvedQuantity,
        keyCode: keyCodeStr,
        label: String(resolvedProduct.productName || '').slice(0, 64),
      },
    };

    return { effectiveButton, isKeypadOverride: true };
  }

  /**
   * Xử lý tín hiệu bấm nút IoT — Gọi Stored Procedure sp_create_order_from_button
   * trong PostgreSQL chống Race-Condition & 2-Phase Commit (BRD-INV-06),
   * có cơ chế Fallback Transaction an toàn qua OrdersRepository.
   */
  async handleButtonEvent(
    device: any,
    eventPayload: {
      eventType: string;
      requestId: string;
      paymentMethod?: string;
      shippingFee?: number;
      battery?: number;
      rssi?: number;
      [key: string]: any;
    },
  ) {
    const { eventType, requestId, paymentMethod = 'COD', shippingFee = 0 } = eventPayload;
    const targetIdentifier = device.deviceId || device.buttonCode || device.id;

    const button = await this.ordersRepo.findButtonByIdentifier(targetIdentifier);

    if (!button) {
      throw new BadRequestException('Nút bấm chưa được đăng ký trong hệ thống');
    }

    if (button.status !== 'ACTIVE') {
      throw new BadRequestException('Nút bấm hiện đang bị tạm dừng hoặc khóa (INACTIVE/LOCKED)');
    }

    if ((button as any).inventoryState === 'RETURN_IN_TRANSIT') {
      throw new BadRequestException('Nút bấm đang trong quá trình yêu cầu trả hàng, không thể đặt hàng');
    }
    if (['IN_PLATFORM_WAREHOUSE', 'ALLOCATED_TO_STORE'].includes((button as any).inventoryState)) {
      throw new BadRequestException('Nút bấm chưa được bàn giao cho khách hàng');
    }

    // Rental Lifecycle Check (Deposit-only: only requires ACTIVE rental, no monthly expiry)
    if (button.rentalId || (button as any).rental) {
      const rental = (button as any).rental;
      if (!rental) {
        throw new BadRequestException('Không tìm thấy thông tin hợp đồng thuê hợp lệ cho nút bấm');
      }
      if (rental.status !== 'ACTIVE') {
        throw new BadRequestException('Hợp đồng thuê nút bấm không ở trạng thái hoạt động để đặt hàng');
      }
    }
    if ((button as any).canOrder === false) {
      throw new BadRequestException('Nút bấm thông minh đang bị tạm khóa tính năng đặt hàng (Khóa trẻ em từ xa hoặc tạm ngưng). Vui lòng kiểm tra trên ứng dụng để tiếp tục đặt hàng.');
    }

    const { effectiveButton, isKeypadOverride } = await this.resolveEffectiveButtonForEvent(button, eventPayload);

    if (!effectiveButton.buttonProducts || effectiveButton.buttonProducts.length === 0) {
      throw new BadRequestException('Nút bấm chưa được cấu hình sản phẩm đặt hàng');
    }

    // 0. Idempotency Check (Safe Hit): Tra cứu đơn hàng cũ nếu trùng requestId
    if (requestId) {
      const existingOrder = await this.ordersRepo.findOrderByButtonAndRequestId(effectiveButton.buttonId, requestId);
      if (existingOrder) {
        return {
          order: toOrderResponseDto(existingOrder),
          isDuplicate: true,
          message: 'Đơn hàng đã được tạo trước đó cho yêu cầu này (Idempotent Hit)',
        };
      }
    }

    // 0.5 Verify store subscription & blocked customer guard BEFORE Goong call or order creation (Ý 4)
    await this.assertButtonStoreAndCustomerEligible(effectiveButton, requestId);

    // 1. Kiểm tra sớm tổng tiền ước tính nếu có giá sản phẩm (Fast-Fail)
    if (effectiveButton.buttonProducts && effectiveButton.buttonProducts.length > 0) {
      let knownSubtotal = 0;
      let allPricesAvailable = true;
      for (const bp of effectiveButton.buttonProducts) {
        if (bp.product && bp.product.basePrice !== undefined && bp.product.basePrice !== null) {
          knownSubtotal += Number(bp.product.basePrice) * bp.quantity;
        } else {
          allPricesAvailable = false;
        }
      }
      if (allPricesAvailable) {
        const estimatedTotal = knownSubtotal + shippingFee;
        if (estimatedTotal < MIN_ORDER_TOTAL_VND) {
          throw new BadRequestException({
            errorCode: 'ORDER_TOTAL_BELOW_MINIMUM',
            message: 'Giá trị đơn hàng tối thiểu là 2.000 VND',
          });
        }
      }
    }

    let newOrderId: any = null;
    let verifiedDeliverySnapshot: VerifiedDeliverySnapshot | null =
      eventPayload.verifiedDeliverySnapshot || null;

    // Physical IoT button press: run Goong 5 km delivery eligibility service on customer's default address
    if (
      !verifiedDeliverySnapshot &&
      this.deliveryEligibilityService &&
      effectiveButton.customerId &&
      eventType !== 'APP_QUICK_REORDER'
    ) {
      const defaultAddress = (effectiveButton.customer as any)?.addresses?.[0] || null;
      const buttonAddress = (effectiveButton as any).address || null;
      try {
        verifiedDeliverySnapshot =
          await this.deliveryEligibilityService.verifyAndResolveForPhysicalButton({
            customerId: effectiveButton.customerId,
            store: effectiveButton.store,
            buttonAddress,
            defaultAddress,
            requestId,
          });
      } catch (eligibilityErr: any) {
        const customerUserId = effectiveButton.customer?.userId || (effectiveButton.customer as any)?.user?.userId;
        if (customerUserId) {
          const errRes =
            typeof eligibilityErr?.getResponse === 'function'
              ? eligibilityErr.getResponse()
              : null;
          const errCode = errRes?.errorCode || errRes?.code || 'DELIVERY_INELIGIBLE';
          const reasonMessage =
            errRes?.message ||
            eligibilityErr?.message ||
            'Địa chỉ giao hàng mặc định nằm ngoài phạm vi 5 km của cửa hàng.';
          await this.ordersRepo
            .createCustomerDeliveryRejectionNotification({
              userId: BigInt(customerUserId),
              buttonCode: effectiveButton.buttonCode || effectiveButton.deviceId,
              reasonMessage,
              errorCode: errCode,
              requestId,
            })
            .catch((notifErr) => {
              this.logger.warn(
                `Failed to create customer delivery rejection notification: ${notifErr.message}`,
              );
            });
        }
        throw eligibilityErr;
      }
    }

    const baseNote = requestId ? `Đơn hàng tự động từ nút bấm IoT [REQ:${requestId}]` : 'Đơn hàng tự động từ nút bấm IoT';
    const numBattery = eventPayload.battery !== undefined ? Number(eventPayload.battery) : (effectiveButton.batteryLevel !== null && effectiveButton.batteryLevel !== undefined ? Number(effectiveButton.batteryLevel) : null);
    const orderNote = (numBattery !== null && numBattery > 0 && numBattery < 20)
      ? `[CẢNH BÁO PIN YẾU: ${numBattery}%] ${baseNote}`
      : baseNote;

    if (verifiedDeliverySnapshot || isKeypadOverride) {
      // When delivery snapshot is verified or KEYPAD_ORDER overrides store/product/quantity,
      // execute atomic transaction with pessimistic row locks and sync activeStoreId/button_keymaps.
      try {
        newOrderId = await this.ordersRepo.createOrderFallbackTx(
          effectiveButton,
          paymentMethod,
          0,
          requestId,
          orderNote,
          verifiedDeliverySnapshot || undefined,
        );
      } catch (fallbackErr: any) {
        if ((fallbackErr?.code === 'P2002' || fallbackErr?.message?.includes('uq_orders_button_request')) && requestId) {
          const existingOrder = await this.ordersRepo.findOrderByButtonAndRequestId(effectiveButton.buttonId, requestId);
          if (existingOrder) {
            return {
              order: toOrderResponseDto(existingOrder),
              isDuplicate: true,
              message: 'Đơn hàng đã được tạo trước đó cho yêu cầu này (Idempotent Hit)',
            };
          }
        }
        throw fallbackErr;
      }
    } else {
      // 1. Cố gắng thực thi qua Stored Procedure PostgreSQL (Atomic với iot_request_id)
      try {
        newOrderId = await this.ordersRepo.executeSpCreateOrder(
          button.buttonId,
          paymentMethod,
          shippingFee,
          orderNote,
          requestId,
        );
      } catch (procErr: any) {
        // Bắt lỗi ràng buộc giá trị đơn hàng tối thiểu từ Stored Procedure (P0010)
        const isBelowMinimum =
          procErr?.code === 'P0010' ||
          procErr?.meta?.code === 'P0010' ||
          procErr?.message?.includes('P0010') ||
          procErr?.message?.includes('Giá trị đơn hàng tối thiểu');
        if (isBelowMinimum) {
          throw new BadRequestException({
            errorCode: 'ORDER_TOTAL_BELOW_MINIMUM',
            message: 'Giá trị đơn hàng tối thiểu là 2.000 VND',
          });
        }

        // Bắt vi phạm Unique Constraint (button_id, iot_request_id) -> Idempotency Safe Hit
        const isUniqueConflict =
          procErr?.code === '23505' ||
          procErr?.meta?.code === '23505' ||
          procErr?.message?.includes('uq_orders_button_request');
        if (isUniqueConflict && requestId) {
          const existingOrder = await this.ordersRepo.findOrderByButtonAndRequestId(button.buttonId, requestId);
          if (existingOrder) {
            return {
              order: toOrderResponseDto(existingOrder),
              isDuplicate: true,
              message: 'Đơn hàng đã được tạo trước đó cho yêu cầu này (Idempotent Hit)',
            };
          }
        }

        // Chỉ fallback khi stored procedure chưa được nạp (mã lỗi 42883 hoặc không tìm thấy function)
        const isMissingProcedure =
          procErr?.meta?.code === '42883' ||
          procErr?.code === '42883';
        if (isMissingProcedure) {
          try {
            newOrderId = await this.ordersRepo.createOrderFallbackTx(button, paymentMethod, shippingFee, requestId, orderNote);
          } catch (fallbackErr: any) {
            if (fallbackErr instanceof BadRequestException) {
              throw fallbackErr;
            }
            if ((fallbackErr?.code === 'P2002' || fallbackErr?.message?.includes('uq_orders_button_request')) && requestId) {
              const existingOrder = await this.ordersRepo.findOrderByButtonAndRequestId(button.buttonId, requestId);
              if (existingOrder) {
                return {
                  order: toOrderResponseDto(existingOrder),
                  isDuplicate: true,
                  message: 'Đơn hàng đã được tạo trước đó cho yêu cầu này (Idempotent Hit)',
                };
              }
            }
            throw fallbackErr;
          }
        } else {
          // Bảo lưu các lỗi nghiệp vụ từ stored procedure (hết hàng, store không hoạt động, v.v.)
          throw new BadRequestException(procErr.message || 'Lỗi khi tạo đơn hàng');
        }
      }
    }

    if (!newOrderId) {
      throw new BadRequestException('Không thể khởi tạo đơn hàng từ hệ thống');
    }

    // Fetch the created order with full details
    const newOrder = await this.ordersRepo.findOrderById(BigInt(newOrderId));

    const formattedOrder = toOrderResponseDto(newOrder);

    const orderPayload = {
      order: formattedOrder,
      buttonCode: effectiveButton.buttonCode,
      customerName: (effectiveButton.customer?.user?.fullName || (effectiveButton.customer as any)?.fullName || ""),
      storeId: effectiveButton.storeId.toString(),
      customerId: effectiveButton.customerId.toString(),
    };

    const customerUserId = effectiveButton.customer?.userId || (effectiveButton.customer as any)?.user?.userId;
    await this.invalidateDashboardCaches(effectiveButton.storeId, customerUserId);

    // Emit Realtime WebSockets AFTER cache invalidation so clients re-fetching don't read stale cached lists
    this.eventsGateway?.emitToStore(effectiveButton.storeId.toString(), 'ORDER_CREATED', orderPayload);
    this.eventsGateway?.emitToCustomer(effectiveButton.customerId.toString(), 'ORDER_CREATED', orderPayload);

    // Send FCM Push Notification
    if (this.notificationsService) {
      const storeOwnerUserId = effectiveButton.store?.ownerUserId;
      this.notificationsService.sendOrderCreated(formattedOrder, customerUserId, storeOwnerUserId).catch((err) => {
        this.logger.warn(`Failed to send order created push notification: ${err.message}`);
      });
    }

    return {
      order: formattedOrder,
      isDuplicate: false,
      message: 'Tạo đơn hàng thành công qua hệ thống xử lý IoT Button!',
    };
  }

  /**
   * Tính phí vận chuyển do server quản lý cho đơn hàng từ nút bấm IoT.
   * Chính sách nền tảng cố định (Fixed Platform Policy):
   * Theo đặc tả hệ thống Smart Order (BRD & CSDL p_shipping_fee DEFAULT 0.00), toàn bộ đơn hàng
   * phát sinh từ nút bấm IoT đều áp dụng chính sách cố định miễn phí giao hàng (0 VND).
   * Server quản lý và ấn định mức phí này, tuyệt đối không chấp nhận client ghi đè phí (chống Tampering).
   */
  private calculateServerShippingFee(_button: any): number {
    return 0;
  }

  /**
   * Mô phỏng tín hiệu bấm nút từ UI để kiểm thử (Sandbox Simulation)
   */
  async simulateButtonPress(body: SimulateButtonPressDto, user: any) {
    const targetIdentifier = body.deviceId || body.buttonCode || body.buttonId;
    if (!targetIdentifier) {
      throw new BadRequestException('Thiếu thông tin nhận diện nút (deviceId, buttonCode hoặc buttonId)');
    }

    const button = await this.ordersRepo.findButtonByIdentifier(targetIdentifier.toString());

    if (!button) {
      throw new NotFoundException('Không tìm thấy nút bấm được chỉ định');
    }

    // Rental Lifecycle Check (Deposit-only: only requires ACTIVE rental, no monthly expiry)
    if (button.rentalId || (button as any).rental) {
      const rental = (button as any).rental;
      if (!rental) {
        throw new BadRequestException('Không tìm thấy thông tin hợp đồng thuê hợp lệ cho nút bấm');
      }
      if (rental.status !== 'ACTIVE') {
        throw new BadRequestException('Hợp đồng thuê nút bấm không ở trạng thái hoạt động để đặt hàng');
      }
    }
    if ((button as any).canOrder === false) {
      throw new BadRequestException('Nút bấm thông minh đang bị tạm khóa tính năng đặt hàng (Khóa trẻ em từ xa hoặc tạm ngưng). Vui lòng kiểm tra trên ứng dụng để tiếp tục đặt hàng.');
    }

    // BOLA Check
    if (user?.role === 'CUSTOMER') {
      if (!user.customerProfileId || button.customerId?.toString() !== user.customerProfileId.toString()) {
        throw new ForbiddenException('Bạn không sở hữu nút bấm này');
      }
    } else if (user?.role === 'STORE_OWNER') {
      if (!user.storeId || button.storeId?.toString() !== user.storeId.toString()) {
        throw new ForbiddenException('Nút bấm không thuộc quyền quản lý của cửa hàng bạn');
      }
    } else if (!['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user?.role)) {
      throw new ForbiddenException('Không có quyền mô phỏng nút bấm này');
    }

    // Phí giao hàng bắt buộc tính từ logic server, không tin cậy client để chống tampering
    const serverShippingFee = this.calculateServerShippingFee(button);

    const result = await this.handleButtonEvent(button, {
      eventType: body.eventType || 'SINGLE_PRESS',
      requestId: body.requestId || `sim_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      paymentMethod: body.paymentMethod || 'COD',
      shippingFee: serverShippingFee,
    });

    return {
      success: true,
      message: 'Mô phỏng bấm nút thành công!',
      data: result,
    };
  }

  /**
   * Kiểm tra điều kiện giao hàng miễn phí 5 km qua Goong trước khi đặt (Endpoint 1: POST /api/v1/orders/delivery-quote)
   */
  async getDeliveryQuote(dto: DeliveryQuoteDto, user: any) {
    if (!user || user.role !== 'CUSTOMER' || !user.customerProfileId) {
      throw new ForbiddenException('Chỉ khách hàng đã xác thực mới có thể kiểm tra khoảng cách giao hàng');
    }

    const deviceId = dto?.deviceId ? String(dto.deviceId).trim() : '';
    if (!deviceId) {
      throw new BadRequestException('Thiếu mã định danh nút bấm (deviceId)');
    }

    const button = await this.ordersRepo.findButtonByDeviceId(deviceId);
    if (!button) {
      throw new NotFoundException('Thiết bị không tồn tại');
    }

    if (button.customerId?.toString() !== user.customerProfileId.toString()) {
      throw new ForbiddenException('Thiết bị không thuộc sở hữu của bạn');
    }

    if (!this.deliveryEligibilityService) {
      throw new BadRequestException('Dịch vụ kiểm tra khoảng cách giao hàng chưa được khởi tạo');
    }

    return this.deliveryEligibilityService.evaluateQuote({
      userId: String(user.userId || user.customerProfileId),
      customerId: BigInt(user.customerProfileId),
      deviceId,
      store: button.store,
      addressIdRaw: dto?.addressId,
    });
  }

  async checkBatchDeliveryEligibility(
    user: any,
    dto: {
      storeIds: string[];
      addressId?: string;
      latitude?: number;
      longitude?: number;
      requestKey?: string;
    },
  ) {
    if (!this.deliveryEligibilityService) {
      throw new BadRequestException('Dịch vụ kiểm tra khoảng cách giao hàng chưa sẵn sàng');
    }
    return this.deliveryEligibilityService.checkBatchEligibility({
      user,
      storeIds: dto.storeIds,
      addressIdRaw: dto.addressId || null,
      latitude: dto.latitude,
      longitude: dto.longitude,
      requestKey: dto.requestKey,
    });
  }

  /**
   * Đặt hàng nhanh từ App dựa trên Nút bấm (Endpoint 2: POST /api/v1/orders/quick-reorder)
   * Hỗ trợ cả chữ ký mới quickReorder(dto, user) và chữ ký cũ quickReorder(user, deviceId, addressId)
   */
  async quickReorder(arg1: QuickReorderDto | any, arg2?: any, arg3?: string, arg4?: string) {
    let dto: QuickReorderDto;
    let user: any;
    let idempotencyKey: string | undefined;

    if (arg1 && typeof arg1 === 'object' && ('deviceId' in arg1 || 'addressId' in arg1) && !('role' in arg1)) {
      dto = arg1 as QuickReorderDto;
      user = arg2;
      idempotencyKey = arg3;
    } else {
      user = arg1;
      dto =
        typeof arg2 === 'string'
          ? { deviceId: arg2, addressId: arg3 }
          : (arg2 || {});
      idempotencyKey = typeof arg2 === 'string' ? arg4 : arg3;
    }

    if (!user) {
      throw new ForbiddenException('Thiếu thông tin người dùng');
    }

    const deviceId = dto?.deviceId ? String(dto.deviceId).trim() : '';
    if (!deviceId) {
      throw new BadRequestException('Thiếu mã định danh nút bấm (deviceId)');
    }

    const button = await this.ordersRepo.findButtonByDeviceId(deviceId);

    if (!button) {
      throw new NotFoundException('Thiết bị không tồn tại');
    }

    if (user.role === 'CUSTOMER') {
      if (!user.customerProfileId) {
        throw new ForbiddenException('Tài khoản khách hàng thiếu hồ sơ định danh');
      }
      if (button.customerId?.toString() !== user.customerProfileId.toString()) {
        throw new ForbiddenException('Thiết bị không thuộc sở hữu của bạn');
      }
    } else if (!['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Chỉ khách hàng mới có thể đặt hàng nhanh qua thiết bị');
    }

    if (!this.deliveryEligibilityService) {
      throw new BadRequestException('Dịch vụ kiểm tra khoảng cách giao hàng chưa được khởi tạo');
    }

    const targetCustomerId = button.customerId
      ? BigInt(button.customerId)
      : BigInt(user.customerProfileId);

    const cleanIdemp = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (cleanIdemp.length > 0 && !/^[A-Za-z0-9._:-]{1,128}$/.test(cleanIdemp)) {
      throw new BadRequestException(
        'idempotencyKey chỉ được chứa ký tự A-Z, a-z, 0-9, ., _, :, - (tối đa 128 ký tự)',
      );
    }
    const requestId = cleanIdemp
      ? `quick_${createHash('sha256').update(cleanIdemp).digest('hex')}`
      : `app_req_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    await this.assertButtonStoreAndCustomerEligible(button, requestId);

    const verifiedDeliverySnapshot =
      await this.deliveryEligibilityService.verifyAndResolveForMobileOrder({
        customerId: targetCustomerId,
        store: button.store,
        addressIdRaw: dto?.addressId ?? (button.addressId ? button.addressId.toString() : undefined),
        requestId,
      });

    const data = await this.handleButtonEvent(button, {
      eventType: 'APP_QUICK_REORDER',
      requestId,
      shippingFee: 0,
      verifiedDeliverySnapshot,
    });

    return data;
  }

  async list(user: any, queryOrStatus?: OrderQueryDto | string) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');

    const query: OrderQueryDto =
      typeof queryOrStatus === 'string'
        ? { status: queryOrStatus }
        : queryOrStatus || {};

    const page = query.page || 1;
    const pageSize = query.pageSize || query.limit || 20;
    const cappedPageSize = Math.min(pageSize, 100);
    const skip = (page - 1) * cappedPageSize;

    const whereClause: any = {};
    if (user.role === 'CUSTOMER') {
      if (!user.customerProfileId) {
        throw new ForbiddenException('Tài khoản khách hàng thiếu hồ sơ định danh (customerProfileId)');
      }
      whereClause.customerId = BigInt(user.customerProfileId);
    } else if (user.role === 'STORE_OWNER') {
      if (!user.storeId) {
        throw new ForbiddenException('Tài khoản cửa hàng thiếu thông tin cửa hàng liên kết (storeId)');
      }
      whereClause.storeId = BigInt(user.storeId);
    } else if (['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      // Admin may view all orders or filter
    } else {
      throw new ForbiddenException('Không có quyền truy cập danh sách đơn hàng');
    }

    if (query.status) {
      whereClause.orderStatus = query.status;
    }
    if (query.paymentStatus) {
      whereClause.paymentStatus = query.paymentStatus;
    }
    if (query.driverId) {
      try {
        whereClause.assignedDriverId = BigInt(query.driverId);
      } catch {
        // ignore
      }
    }
    if (query.fromDate || query.toDate) {
      whereClause.orderDate = {};
      if (query.fromDate) whereClause.orderDate.gte = new Date(query.fromDate);
      if (query.toDate) whereClause.orderDate.lte = new Date(query.toDate);
    }

    const compute = async () => {
      const { orders, total } = await this.ordersRepo.findPaginatedOrders(
        whereClause,
        skip,
        cappedPageSize,
      );
      const totalPages = Math.ceil(total / cappedPageSize);

      return {
        orders: orders.map((o) => toOrderResponseDto(o)),
        pagination: {
          page,
          pageSize: cappedPageSize,
          totalItems: total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      };
    };

    if (this.cacheService && typeof this.cacheService.getOrSet === 'function') {
      const scopeId =
        user.role === 'CUSTOMER'
          ? `cust:${user.customerProfileId}`
          : user.role === 'STORE_OWNER'
            ? `store:${user.storeId}`
            : `admin:${user.userId || user.id || 'all'}`;
      const cacheKey = `orders:list:${user.role}:${scopeId}:${page}:${cappedPageSize}:${query.status || ''}:${query.paymentStatus || ''}:${query.driverId || ''}:${query.fromDate || ''}:${query.toDate || ''}`;
      return this.cacheService.getOrSet(cacheKey, 10, compute);
    }

    return compute();
  }

  async getDeliveryQueue(user: any, page: number = 1, pageSize: number = 20) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    const isAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role);
    if (!isAdmin && user.role !== 'STORE_OWNER') {
      throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản trị mới có quyền xem hàng đợi giao hàng');
    }
    if (!isAdmin && !user.storeId) {
      throw new ForbiddenException('Tài khoản chủ cửa hàng thiếu thông tin cửa hàng liên kết (storeId)');
    }

    const cappedPageSize = Math.min(pageSize, 100);
    const skip = (page - 1) * cappedPageSize;

    const storeId: bigint | undefined = !isAdmin || user?.storeId ? BigInt(user.storeId) : undefined;

    const { orders, total } = await this.ordersRepo.findDeliveryQueueOrders(
      storeId,
      skip,
      cappedPageSize,
    );
    const totalPages = Math.ceil(total / cappedPageSize);

    return {
      orders: orders.map((o) => toOrderResponseDto(o)),
      pagination: {
        page,
        pageSize: cappedPageSize,
        totalItems: total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  async getTimeline(orderIdStr: string, user: any): Promise<OrderTimelineResponseDto> {
    let orderId: bigint;
    try {
      orderId = BigInt(orderIdStr);
    } catch {
      throw new BadRequestException('Mã đơn hàng không hợp lệ');
    }

    const order = await this.ordersRepo.findOrderForTimeline(orderId);
    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    // BOLA / IDOR Protection: verify ownership
    if (user && !['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role)) {
      const isCustomerOwner =
        user.customerProfileId && order.customerId === BigInt(user.customerProfileId);
      const isStoreOwner = user.storeId && order.storeId === BigInt(user.storeId);
      const isAssignedDriver = user.userId && order.assignedDriverId === BigInt(user.userId);
      if (!isCustomerOwner && !isStoreOwner && !isAssignedDriver) {
        throw new ForbiddenException({
          success: false,
          code: 'ACCESS_DENIED',
          message: 'Bạn không có quyền xem thông tin dòng thời gian đơn hàng này.',
        });
      }
    }

    return OrderTimelineResponseDto.fromOrder(order);
  }

  async getById(id: string | number | bigint, user?: any) {
    if (typeof id === 'string' && !/^\d+$/.test(id)) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }
    const targetOrderId = BigInt(id);
    const order = await this.ordersRepo.findOrderById(targetOrderId);

    if (!order) return null;

    // BOLA / IDOR Protection: verify ownership
    if (user && !['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role)) {
      const isCustomerOwner = user.customerProfileId && order.customerId === BigInt(user.customerProfileId);
      const isStoreOwner = user.storeId && order.storeId === BigInt(user.storeId);
      if (!isCustomerOwner && !isStoreOwner) {
        throw new ForbiddenException({
          success: false,
          code: 'ACCESS_DENIED',
          message: 'Bạn không có quyền xem đơn hàng này.',
        });
      }
    }

    return toOrderResponseDto(order);
  }

  async cancelOrder(orderId: string | number | bigint, reason: string = 'Khách hàng hủy đơn', user?: any) {
    const rawIdStr = String(orderId ?? '').trim();
    if (!/^[1-9]\d{0,18}$/.test(rawIdStr)) {
      throw new BadRequestException('Mã đơn hàng orderId không hợp lệ');
    }
    const targetOrderId = BigInt(rawIdStr);
    const order = await this.ordersRepo.findOrderById(targetOrderId);

    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    // BOLA / IDOR Protection: verify ownership BEFORE checking status or returning order details
    if (user && !['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role)) {
      const isCustomerOwner = user.customerProfileId && order.customerId === BigInt(user.customerProfileId);
      const isStoreOwner = user.storeId && order.storeId === BigInt(user.storeId);
      if (!isCustomerOwner && !isStoreOwner) {
        throw new ForbiddenException({
          success: false,
          code: 'ACCESS_DENIED',
          message: 'Bạn không có quyền hủy đơn hàng này.',
        });
      }
    }

    if (order.orderStatus === 'CANCELLED') {
      return toOrderResponseDto(order);
    }

    // Cancellation window validation (BRD-ORD-CANCEL)
    const isButtonOrder = !!(order as any).buttonId;
    const cancelWindowSeconds = Number((order as any).button?.cancelWindowSeconds ?? 120);
    const elapsedSeconds = (Date.now() - new Date(order.createdAt).getTime()) / 1000;

    const isPrivilegedStaff =
      user && ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'STORE_OWNER'].includes(user.role);

    // If caller is CUSTOMER or unprivileged
    if (!isPrivilegedStaff) {
      if (isButtonOrder) {
        if (!['PENDING', 'DELIVERY_FAILED'].includes(order.orderStatus)) {
          throw new BadRequestException(
            `Khách hàng chỉ có thể hủy đơn hàng khi đơn ở trạng thái PENDING hoặc DELIVERY_FAILED. Trạng thái hiện tại: ${order.orderStatus}`,
          );
        }
        if (order.orderStatus === 'PENDING' && elapsedSeconds > cancelWindowSeconds) {
          throw new BadRequestException(
            `Đã hết thời gian cho phép hủy đơn hàng từ nút bấm (${cancelWindowSeconds} giây kể từ khi đặt đơn). Cửa sổ hủy đã kết thúc.`,
          );
        }
      } else {
        // Storefront orders can be cancelled while PENDING, CONFIRMED, or after DELIVERY_FAILED (Hướng B)
        if (!['PENDING', 'CONFIRMED', 'DELIVERY_FAILED'].includes(order.orderStatus)) {
          throw new BadRequestException(
            `Đơn hàng đã được xử lý (${order.orderStatus}), không thể tự hủy. Vui lòng liên hệ cửa hàng để được hỗ trợ.`,
          );
        }
      }
    }

    if (!['PENDING', 'CONFIRMED', 'PREPARING', 'PROCESSING', 'DELIVERY_FAILED'].includes(order.orderStatus)) {
      throw new BadRequestException('Đơn hàng đã được xử lý giao hàng hoặc hoàn tất, không thể hủy');
    }

    const updated = await this.ordersRepo.cancelOrderAtomicTx(
      targetOrderId,
      reason,
      user?.userId || user?.id,
      'CANCELLED',
      { mode: 'MANUAL' },
    );
    if ((updated as any)?.skipped) {
      throw new ConflictException({
        success: false,
        errorCode: (updated as any).skippedReason || 'ORDER_CANCELLATION_SKIPPED',
        message: 'Không thể hủy đơn hàng do trạng thái hoặc phương thức thanh toán đã thay đổi',
      });
    }

    // Ý 7: Cancel any active remote PayOS links best-effort after DB commit
    const cancelledLinkIds = (updated as any)?.__cancelledPayosLinkIds;
    if (Array.isArray(cancelledLinkIds) && cancelledLinkIds.length > 0) {
      await this.paymentsService?.cancelRemotePayosLinksBestEffort?.(
        cancelledLinkIds,
        reason || 'Đơn hàng đã bị hủy',
      );
    }
    const formattedOrder = toOrderResponseDto(updated);
    const customerUserId = order.customer?.userId || (order.customer as any)?.user?.userId;
    await this.invalidateDashboardCaches(order.storeId, customerUserId);

    const cancelPayload = { order: formattedOrder, reason, storeId: order.storeId.toString(), customerId: order.customerId ? order.customerId.toString() : null };
    this.eventsGateway.emitToStore(order.storeId.toString(), 'ORDER_CANCELLED', cancelPayload);
    if (order.customerId) {
      this.eventsGateway.emitToCustomer(order.customerId.toString(), 'ORDER_CANCELLED', cancelPayload);
    }
    if ((order as any).assignedDriverId) {
      this.eventsGateway?.emitToDriver?.((order as any).assignedDriverId.toString(), 'ORDER_CANCELLED', cancelPayload);
    }
    await this.notifyCustomerOrderCancelled({
      orderId: order.orderId,
      orderCode: formattedOrder.orderCode,
      storeId: order.storeId,
      customerUserId,
      reason,
    });
    await this.notifyStoreOwnerRefundRequired(order, updated, formattedOrder);

    return formattedOrder;
  }

  /**
   * Dispatch FCM push & in-app notification when an order is cancelled
   * so locked/backgrounded mobile devices wake immediately.
   */
  async notifyCustomerOrderCancelled(params: {
    orderId: bigint | number | string;
    orderCode?: string | null;
    storeId: bigint | number | string;
    customerUserId?: bigint | number | string | null;
    reason?: string | null;
  }) {
    if (!params.customerUserId || typeof this.notificationsService?.createAndDispatchNotification !== 'function') {
      return;
    }

    const orderIdStr = params.orderId.toString();
    const fullOrderCode = params.orderCode || orderIdStr;
    const rawCode = String(fullOrderCode);
    const shortCode = rawCode.includes('-') ? rawCode.split('-').pop() : rawCode;

    await this.notificationsService
      .createAndDispatchNotification({
        userId: BigInt(params.customerUserId),
        type: 'ORDER_CANCELLED',
        title: `Đã hủy đơn #${shortCode}`,
        body: params.reason
          ? `Đơn #${shortCode} đã hủy: ${params.reason}`
          : `Đơn #${shortCode} đã được hủy.`,
        data: {
          type: 'ORDER_CANCELLED',
          status: 'CANCELLED',
          orderId: orderIdStr,
          orderCode: fullOrderCode,
          storeId: params.storeId.toString(),
        },
        idempotencyKey: `order_cancelled:${orderIdStr}`,
      })
      .catch(() => {});
  }

  private async notifyStoreOwnerRefundRequired(order: any, updated: any, formattedOrder: any) {
    const storeOwnerUserId = updated?.store?.ownerUserId || order?.store?.ownerUserId;
    const statusUpper = String(formattedOrder?.orderStatus || '').toUpperCase();
    if (
      ['CANCELLED', 'REJECTED'].includes(statusUpper) &&
      formattedOrder?.paymentStatus === 'REFUND_PENDING' &&
      storeOwnerUserId &&
      this.notificationsService
    ) {
      const isRejected = statusUpper === 'REJECTED';
      const actionVerb = isRejected ? 'từ chối' : 'hủy';
      const amountText = Number(formattedOrder.totalAmount || 0).toLocaleString('vi-VN');
      await this.notificationsService
        .createAndDispatchNotification({
          userId: BigInt(storeOwnerUserId),
          type: 'ORDER_REFUND_REQUIRED',
          title: `Đơn hàng đã thanh toán bị ${actionVerb} — cần hoàn tiền`,
          body: `Đơn hàng #${formattedOrder.orderCode || order.orderId} (${amountText}đ) đã bị ${actionVerb} và cần chủ cửa hàng xác nhận hoàn tiền cho khách.`,
          data: {
            orderId: order.orderId.toString(),
            orderCode: formattedOrder.orderCode,
            storeId: order.storeId.toString(),
            refundAmount: Number(formattedOrder.totalAmount || 0),
            orderStatus: statusUpper,
            paymentStatus: 'REFUND_PENDING',
          },
          idempotencyKey: `order_refund_required:${order.orderId.toString()}`,
        })
        .catch(() => {});

      this.eventsGateway?.emitToStore(order.storeId.toString(), 'ORDER_REFUND_REQUIRED', {
        orderId: order.orderId.toString(),
        orderCode: formattedOrder.orderCode,
        storeId: order.storeId.toString(),
        refundAmount: Number(formattedOrder.totalAmount || 0),
        orderStatus: statusUpper,
        paymentStatus: 'REFUND_PENDING',
      });
    }
  }

  /**
   * Xử lý hoàn tiền cho đơn hàng online đã hủy (REFUND_PENDING -> REFUNDED)
   * Bắt buộc chỉ SUPER_ADMIN và chi hộ xác thực qua PaymentRefundsService + PayOSPayoutService.
   */
  async refundOrder(
    orderId: string | number | bigint,
    refundDto: { customerBankAccountId?: string; refundReference?: string; adminNote?: string },
    user?: any,
  ) {
    if (!user || user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException({
        success: false,
        code: 'ACCESS_DENIED',
        message: 'Chỉ SUPER_ADMIN mới có quyền phát lệnh hoàn tiền đơn hàng PayOS.',
      });
    }

    const targetOrderId = BigInt(orderId);
    const order = await this.ordersRepo.findOrderById(targetOrderId);

    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    if (order.paymentStatus === 'REFUNDED') {
      return toOrderResponseDto(order);
    }

    if (order.paymentStatus !== 'REFUND_PENDING') {
      throw new BadRequestException(
        `Đơn hàng không ở trạng thái chờ hoàn tiền (Trạng thái thanh toán hiện tại: ${order.paymentStatus})`,
      );
    }

    if (!this.paymentRefundsService) {
      throw new BadRequestException(
        'MANUAL_ORDER_REFUND_DEPRECATED: Hệ thống chi hộ và đối soát chứng từ hoàn tiền PayOS chưa sẵn sàng.',
      );
    }

    const obligations = await this.paymentRefundsService.ensureOrderRefundObligations(targetOrderId);
    const mainObligations = (obligations || []).filter((o: any) =>
      ['ORDER_REFUND', 'LEGACY_UNCLASSIFIED'].includes(o.obligationType),
    );
    if (mainObligations.length === 0) {
      throw new BadRequestException(
        'Đơn hàng chưa có chứng từ thu tiền (receipt) hoặc nghĩa vụ hoàn tiền hợp lệ để chi hộ xác thực.',
      );
    }

    const openMainObligations = mainObligations.filter(
      (o: any) => !['REFUNDED', 'CANCELLED'].includes(o.status),
    );

    for (const obl of openMainObligations) {
      const resultObl = await this.paymentRefundsService.initiateObligationPayout(
        obl.obligationId,
        {
          customerBankAccountId: refundDto?.customerBankAccountId,
          note: refundDto?.adminNote,
        },
        user,
      );
      if (
        resultObl &&
        ['READY_FOR_PAYOUT', 'PENDING_RECIPIENT_VERIFICATION'].includes(resultObl.status)
      ) {
        throw new BadRequestException(
          resultObl.failureReason ||
          'Yêu cầu chi hoàn tiền PayOS cho đơn hàng bị từ chối hoặc chưa đủ điều kiện thụ hưởng.',
        );
      }
    }

    const updated = await this.ordersRepo.findOrderById(targetOrderId);
    const formattedOrder = toOrderResponseDto(updated || order);

    if (updated?.paymentStatus === 'REFUNDED') {
      const customerUserId = order.customer?.userId || (order.customer as any)?.user?.userId;
      if (customerUserId && this.notificationsService) {
        const refundVnd = Number(order.totalAmount).toLocaleString('vi-VN');
        await this.notificationsService
          .createAndDispatchNotification({
            userId: customerUserId,
            type: 'ORDER_REFUNDED',
            title: 'Hoàn tiền đơn hàng thành công',
            body: `Đơn hàng #${order.orderCode} đã được hoàn tiền thành công (${refundVnd} ₫).`,
            data: {
              orderId: order.orderId.toString(),
              orderCode: order.orderCode,
              refundAmount: Number(order.totalAmount),
            },
            idempotencyKey: `order_refund:${order.orderId.toString()}`,
          })
          .catch(() => { });
      }

      if (this.eventsGateway) {
        const refundPayload = {
          order: formattedOrder,
          storeId: order.storeId.toString(),
          customerId: order.customerId ? order.customerId.toString() : null,
        };
        this.eventsGateway.emitToStore(order.storeId.toString(), 'ORDER_REFUNDED', refundPayload);
        if (order.customerId) {
          this.eventsGateway.emitToCustomer(order.customerId.toString(), 'ORDER_REFUNDED', refundPayload);
        }
      }

      await this.invalidateDashboardCaches(order.storeId, customerUserId);
    }

    return formattedOrder;
  }

  async updateOrderStatus(orderId: string | number | bigint, newStatus: string, user?: any, reason?: string) {
    if (!/^[1-9]\d{0,18}$/.test(String(orderId ?? '').trim())) {
      throw new BadRequestException('Mã đơn hàng orderId không hợp lệ');
    }
    const targetOrderId = BigInt(orderId);
    const order = await this.ordersRepo.findOrderById(targetOrderId);

    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    if (user) {
      const isSuperAdmin = user.role === 'SUPER_ADMIN' || user.role === 'SYSTEM_ADMIN';
      const isSameStore = user.storeId && order.storeId && user.storeId.toString() === order.storeId.toString();
      if (!isSuperAdmin && !isSameStore) {
        throw new ForbiddenException('Bạn không có quyền cập nhật đơn hàng của cửa hàng khác');
      }
    }

    // Idempotent check: if already at target status, return directly
    if (order.orderStatus === newStatus) {
      return toOrderResponseDto(order);
    }

    // Validate transition graph according to BRD
    const allowedNext = ALLOWED_ORDER_TRANSITIONS[order.orderStatus] || [];
    if (!allowedNext.includes(newStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái đơn hàng từ ${order.orderStatus} sang ${newStatus}`,
      );
    }

    if (['SHIPPING', 'DELIVERED', 'DELIVERY_FAILED'].includes(newStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái sang ${newStatus} qua cập nhật chung. Vui lòng sử dụng quy trình giao hàng chuyên dụng (claim-delivery / complete-delivery / fail-delivery) với bằng chứng giao hàng (POD) và xác thực tài xế.`,
      );
    }

    let updated: any;
    let resolvedCancelReason: string | undefined;
    if (newStatus === 'COMPLETED') {
      updated = await this.ordersRepo.completeOrderAtomicTx(targetOrderId);
    } else if (['CANCELLED', 'REJECTED'].includes(newStatus)) {
      resolvedCancelReason =
        typeof reason === 'string' && reason.trim().length > 0
          ? reason.trim()
          : newStatus === 'REJECTED'
            ? 'Cửa hàng từ chối tiếp nhận đơn'
            : 'Cập nhật hủy đơn';
      updated = await this.ordersRepo.cancelOrderAtomicTx(
        targetOrderId,
        resolvedCancelReason,
        user?.userId || user?.id,
        newStatus as 'CANCELLED' | 'REJECTED',
        { mode: 'MANUAL' },
      );
      if ((updated as any)?.skipped) {
        throw new ConflictException({
          success: false,
          errorCode: (updated as any).skippedReason || 'ORDER_CANCELLATION_SKIPPED',
          message: 'Không thể cập nhật hủy đơn hàng do trạng thái đơn đã thay đổi',
        });
      }
      const cancelledLinkIds = (updated as any)?.__cancelledPayosLinkIds;
      if (Array.isArray(cancelledLinkIds) && cancelledLinkIds.length > 0) {
        await this.paymentsService?.cancelRemotePayosLinksBestEffort?.(
          cancelledLinkIds,
          resolvedCancelReason,
        );
      }
    } else {
      updated = await this.ordersRepo.transitionOrderStatusAtomicTx(
        targetOrderId,
        newStatus,
        user?.userId || user?.id,
        `Chuyển trạng thái sang ${newStatus}`,
      );
    }

    const formattedOrder = toOrderResponseDto(updated);
    const customerUserId = order.customer?.userId || (order.customer as any)?.user?.userId;
    await this.invalidateDashboardCaches(order.storeId, customerUserId);

    const statusPayload = {
      order: formattedOrder,
      ...(resolvedCancelReason ? { reason: formattedOrder.failureNote || resolvedCancelReason } : {}),
      storeId: order.storeId.toString(),
      customerId: order.customerId ? order.customerId.toString() : null,
    };
    this.eventsGateway.emitToStore(order.storeId.toString(), 'ORDER_STATUS_CHANGED', statusPayload);
    if (order.customerId) {
      this.eventsGateway.emitToCustomer(order.customerId.toString(), 'ORDER_STATUS_CHANGED', statusPayload);
    }

    // Send FCM Push Notification
    if (this.notificationsService) {
      this.notificationsService.sendOrderStatusChanged(formattedOrder, customerUserId, newStatus).catch((err) => {
        this.logger.warn(`Failed to send order status changed push notification: ${err.message}`);
      });
    }

    if (newStatus === 'READY_FOR_DELIVERY') {
      const readyPayload = {
        orderId: formattedOrder.orderId,
        orderCode: formattedOrder.orderCode,
        storeId: formattedOrder.storeId,
        customerName: formattedOrder.customer?.fullName || 'Khách hàng',
        addressDetail: formattedOrder.shippingAddress || '',
        totalAmount: formattedOrder.totalAmount,
        itemCount: formattedOrder.items?.length || 0,
        shippingLatitude: formattedOrder.shippingLatitude,
        shippingLongitude: formattedOrder.shippingLongitude,
      };
      this.eventsGateway.emitToStore(order.storeId.toString(), 'ORDER_READY_FOR_DELIVERY', readyPayload);
    }

    await this.notifyStoreOwnerRefundRequired(order, updated, formattedOrder);

    return formattedOrder;
  }


  async claimOrder(orderId: string | number | bigint, user: any) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    if (!['STORE_OWNER', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản trị viên mới có quyền nhận giao đơn hàng');
    }
    if (!user.storeId && !['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Tài khoản thiếu thông tin cửa hàng liên kết (storeId)');
    }

    const targetOrderId = BigInt(orderId);
    const order = await this.ordersRepo.findOrderById(targetOrderId);
    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    const storeId = user.storeId ? BigInt(user.storeId) : order.storeId;
    const driverId = BigInt(user.userId || user.id);

    const updated = await this.ordersRepo.claimOrderAtomicTx(targetOrderId, storeId, driverId);
    const formatted = toOrderResponseDto(updated);

    const customerUserId =
      order.customer?.userId || (order.customer as any)?.user?.userId || (updated as any)?.customer?.userId;
    await this.invalidateDashboardCaches(storeId, customerUserId);

    // Emit socket events after cache invalidation
    const payload = { order: formatted, storeId: storeId.toString(), driverId: driverId.toString() };
    this.eventsGateway.emitToStore(storeId.toString(), 'ORDER_CLAIMED', payload);
    this.eventsGateway.emitToStore(storeId.toString(), 'ORDER_STATUS_CHANGED', payload);
    this.eventsGateway?.emitToDriver?.(driverId.toString(), 'ORDER_CLAIMED', payload);
    if (order.customerId) {
      this.eventsGateway.emitToCustomer(order.customerId.toString(), 'ORDER_CLAIMED', payload);
      this.eventsGateway.emitToCustomer(order.customerId.toString(), 'ORDER_STATUS_CHANGED', payload);
    }

    if (customerUserId && this.notificationsService?.sendOrderStatusChanged) {
      await this.notificationsService.sendOrderStatusChanged(formatted, customerUserId, 'SHIPPING').catch(() => {});
    }

    return formatted;
  }

  async takeoverLegacyDelivery(orderId: string | number | bigint, user: any) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    if (!['STORE_OWNER', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Chỉ chủ cửa hàng mới có quyền tiếp nhận lại đơn hàng đang giao');
    }
    const isAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role);
    if (!isAdmin && !user.storeId) {
      throw new ForbiddenException('Tài khoản thiếu thông tin cửa hàng liên kết (storeId)');
    }

    const targetOrderId = BigInt(orderId);
    const actorUserId = BigInt(user.userId || user.id);
    const expectedStoreId = user.storeId ? BigInt(user.storeId) : null;

    const updated = await this.ordersRepo.takeoverShippingOrderTx(
      targetOrderId,
      expectedStoreId,
      actorUserId,
      isAdmin,
    );
    const formatted = toOrderResponseDto(updated);
    const takeoverCustomerUserId = updated.customerId ? (updated as any).customer?.userId : undefined;
    await this.invalidateDashboardCaches(updated.storeId, takeoverCustomerUserId);
    const takeoverPayload = {
      order: formatted,
      storeId: updated.storeId.toString(),
      driverId: actorUserId.toString(),
      reclaimedFromLegacyDriver: true,
    };
    this.eventsGateway.emitToStore(updated.storeId.toString(), 'ORDER_CLAIMED', takeoverPayload);
    this.eventsGateway?.emitToDriver?.(actorUserId.toString(), 'ORDER_CLAIMED', takeoverPayload);
    if (updated.customerId) {
      this.eventsGateway?.emitToCustomer?.(updated.customerId.toString(), 'ORDER_CLAIMED', takeoverPayload);
      this.eventsGateway?.emitToCustomer?.(updated.customerId.toString(), 'ORDER_STATUS_CHANGED', takeoverPayload);
    }
    if (takeoverCustomerUserId && this.notificationsService?.sendOrderStatusChanged) {
      await this.notificationsService
        .sendOrderStatusChanged(formatted, takeoverCustomerUserId, 'SHIPPING')
        .catch(() => {});
    }
    return formatted;
  }

  async completeDelivery(orderId: string | number | bigint, dto: DeliverOrderDto, user: any) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    if (!['STORE_OWNER', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản trị viên mới có quyền hoàn tất giao hàng');
    }
    if (user.role === 'STORE_OWNER' && !user.storeId) {
      throw new ForbiddenException('Tài khoản chủ cửa hàng thiếu thông tin cửa hàng liên kết (storeId)');
    }

    const rawOrderId = String(orderId ?? '').trim();
    if (!/^[1-9]\d{0,18}$/.test(rawOrderId)) {
      throw new BadRequestException('Mã đơn hàng orderId không hợp lệ');
    }
    const targetOrderId = BigInt(rawOrderId);
    const updated = await this.ordersRepo.completeDeliveryAtomicTx(targetOrderId, user, dto);

    // Ý 1: Cancel lingering remote PayOS QR link if an unpaid PAYOS order was settled with COD at doorstep
    const cancelledLinkIds = (updated as any)?.__cancelledPayosLinkIds;
    if (Array.isArray(cancelledLinkIds) && cancelledLinkIds.length > 0) {
      await this.paymentsService?.cancelRemotePayosLinksBestEffort?.(
        cancelledLinkIds,
        'Đơn hàng đã thanh toán tiền mặt (COD) khi giao hàng',
      );
    }

    const formatted = toOrderResponseDto(updated);

    const deliveredCustomerUserId = updated.customerId ? updated.customer?.userId : undefined;
    await this.invalidateDashboardCaches(updated.storeId, deliveredCustomerUserId);

    const targetDriverId = ((updated as any).assignedDriverId || user.userId || user.id)?.toString();
    const payload = { order: formatted, storeId: updated.storeId.toString(), driverId: targetDriverId };
    try {
      this.eventsGateway?.emitToStore?.(updated.storeId.toString(), 'ORDER_STATUS_CHANGED', payload);
      this.eventsGateway?.emitToStore?.(updated.storeId.toString(), 'ORDER_DELIVERED', payload);
      if (targetDriverId) {
        this.eventsGateway?.emitToDriver?.(targetDriverId, 'ORDER_DELIVERED', payload);
      }
      if (updated.customerId) {
        this.eventsGateway?.emitToCustomer?.(updated.customerId.toString(), 'ORDER_STATUS_CHANGED', payload);
        this.eventsGateway?.emitToCustomer?.(updated.customerId.toString(), 'ORDER_DELIVERED', payload);
      }
    } catch (emitErr: any) {
      this.logger.warn(
        `Failed post-commit websocket emit in completeDelivery for order ${orderId}: ${emitErr?.message || emitErr}`,
      );
    }

    if (deliveredCustomerUserId && this.notificationsService?.sendOrderStatusChanged) {
      await this.notificationsService
        .sendOrderStatusChanged(formatted, deliveredCustomerUserId, 'DELIVERED')
        .catch(() => {});
    }

    return formatted;
  }

  async failDelivery(orderId: string | number | bigint, dto: DeliveryFailureDto, user: any) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    if (!['STORE_OWNER', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản trị viên mới có quyền cập nhật giao hàng thất bại');
    }
    if (user.role === 'STORE_OWNER' && !user.storeId) {
      throw new ForbiddenException('Tài khoản chủ cửa hàng thiếu thông tin cửa hàng liên kết (storeId)');
    }

    const targetOrderId = BigInt(orderId);
    const updated = await this.ordersRepo.failDeliveryAtomicTx(targetOrderId, user, dto);
    const formatted = toOrderResponseDto(updated);

    await this.invalidateDashboardCaches(updated.storeId, updated.customerId ? updated.customer?.userId : undefined);

    const targetFailDriverId = ((updated as any).assignedDriverId || user.userId || user.id)?.toString();
    const payload = {
      order: formatted,
      reasonCode: dto.failureReasonCode,
      note: dto.failureNote,
      evidenceImageUrl: dto.evidenceImageUrl,
      storeId: updated.storeId.toString(),
      driverId: targetFailDriverId,
    };
    this.eventsGateway.emitToStore(updated.storeId.toString(), 'ORDER_DELIVERY_FAILED', payload);
    this.eventsGateway.emitToStore(updated.storeId.toString(), 'ORDER_STATUS_CHANGED', payload);
    if (targetFailDriverId) {
      this.eventsGateway?.emitToDriver?.(targetFailDriverId, 'ORDER_DELIVERY_FAILED', payload);
    }
    if (updated.customerId) {
      this.eventsGateway.emitToCustomer(updated.customerId.toString(), 'ORDER_DELIVERY_FAILED', payload);
      this.eventsGateway.emitToCustomer(updated.customerId.toString(), 'ORDER_STATUS_CHANGED', payload);
    }

    return formatted;
  }

  async getDriverOrders(user: any, query: DriverOrdersQueryDto) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    if (!user.storeId) {
      throw new ForbiddenException('Tài khoản thiếu thông tin cửa hàng liên kết (storeId)');
    }
    const driverId = BigInt(user.userId || user.id);
    const storeId = BigInt(user.storeId);

    const result = await this.ordersRepo.findDriverOrders(driverId, storeId, query);
    return {
      orders: result.orders.map((o: any) => toOrderResponseDto(o)),
      pagination: result.pagination,
      summary: result.summary,
    };
  }

  /**
   * Tạo đơn hàng Storefront trực tiếp từ Web, gọi Repository transaction và phát Event an toàn (Task 1.1)
   */
  async createStorefrontOrder(
    body: CreateStorefrontOrderDto,
    customerUserId?: string | bigint,
    idempotency?: {
      actorScope?: string;
      idempotencyKey: string;
      requestHash?: string;
      recordId?: bigint;
      lockToken?: string;
    },
  ) {
    const { storeId: rawStoreId, items, customerName, customerPhone, deliveryAddress, paymentMethod, orderNote } = body;

    const normalizedPaymentMethod = String(paymentMethod || '').toUpperCase();
    if (!customerUserId && normalizedPaymentMethod === 'PAYOS') {
      throw new ForbiddenException('Vui lòng đăng nhập tài khoản khách hàng để thanh toán đơn hàng qua PayOS');
    }

    let storeId: bigint;
    try {
      if (!/^[1-9]\d{0,18}$/.test(String(rawStoreId))) throw new Error();
      storeId = BigInt(rawStoreId);
    } catch {
      throw new BadRequestException('Mã cửa hàng storeId không hợp lệ');
    }

    let customerUserBigInt: bigint | undefined = undefined;
    if (customerUserId) {
      try {
        customerUserBigInt = BigInt(customerUserId);
      } catch {
        // ignore invalid customer id
      }
    }

    let deliverySnapshot:
      | {
          distanceMeters?: number;
          deliveryDistanceSource?: string;
          shippingLatitude?: number;
          shippingLongitude?: number;
          deliveryAddressId?: bigint;
        }
      | undefined;

    if (
      this.deliveryEligibilityService &&
      typeof this.ordersRepo.findStoreBasicById === 'function'
    ) {
      const store = await this.ordersRepo.findStoreBasicById(storeId);
      if (!store) {
        throw new NotFoundException('Cửa hàng không tồn tại');
      }
      const customerProfile =
        customerUserBigInt && typeof this.ordersRepo.findCustomerProfileByUserId === 'function'
          ? await this.ordersRepo.findCustomerProfileByUserId(customerUserBigInt)
          : null;

      deliverySnapshot = await this.deliveryEligibilityService.verifyForStorefrontOrder({
        store,
        customerId: customerProfile?.customerId ?? null,
        addressIdRaw: body.addressId,
        latitude: body.latitude,
        longitude: body.longitude,
        deliveryAddress,
        requestId: idempotency?.idempotencyKey,
      });
    }

    const createdOrder = await this.ordersRepo.createStorefrontOrderTx({
      storeId,
      items,
      customerName,
      customerPhone,
      deliveryAddress,
      paymentMethod,
      orderNote,
      customerUserId: customerUserBigInt,
      deliverySnapshot,
      idempotency,
    });
    const isRecoveredIdempotentReplay = Boolean(
      (createdOrder as any)?.__reusedFromCheckoutIdempotency,
    );

    // Event emission after transaction successfully committed
    const orderPayload = {
      order: {
        id: createdOrder.orderId.toString(),
        orderId: createdOrder.orderId.toString(),
        orderNumber: createdOrder.orderCode,
        orderCode: createdOrder.orderCode,
        storeId: createdOrder.storeId.toString(),
        totalAmount: Number(createdOrder.totalAmount),
        subtotalAmount: Number(createdOrder.subtotalAmount),
        shippingFee: Number(createdOrder.shippingFee),
        status: createdOrder.orderStatus,
        orderStatus: createdOrder.orderStatus,
        paymentStatus: createdOrder.paymentStatus,
        paymentMethod: createdOrder.paymentMethod,
        customerName: createdOrder.shippingRecipientName,
        customerPhone: createdOrder.shippingPhone,
        deliveryAddress: createdOrder.shippingAddress,
        items: createdOrder.items.map((it: any) => ({
          orderItemId: it.orderItemId.toString(),
          productId: it.productId.toString(),
          productName: it.productNameSnapshot,
          product: { name: it.productNameSnapshot },
          quantity: it.quantity,
          unitPrice: Number(it.finalUnitPrice),
          totalPrice: Number(it.itemSubtotal),
        })),
        createdAt: createdOrder.createdAt,
      },
      orderNumber: createdOrder.orderCode,
      orderCode: createdOrder.orderCode,
      customerName: createdOrder.shippingRecipientName,
      customerPhone: createdOrder.shippingPhone,
      productName: createdOrder.items[0]?.productNameSnapshot || 'Nhu yếu phẩm',
      quantity: createdOrder.items[0]?.quantity || 1,
      totalAmount: Number(createdOrder.totalAmount),
      deliveryAddress: createdOrder.shippingAddress,
      orderId: createdOrder.orderId.toString(),
      id: createdOrder.orderId.toString(),
      storeId: storeId.toString(),
      customerId: createdOrder.customerId ? createdOrder.customerId.toString() : null,
    };

    if (!isRecoveredIdempotentReplay) {
      await this.invalidateDashboardCaches(
        storeId,
        createdOrder.customerId ? customerUserBigInt?.toString() : undefined,
      );
      this.eventsGateway?.emitToStore(storeId.toString(), 'ORDER_CREATED', orderPayload);
      if (createdOrder.customerId) {
        this.eventsGateway?.emitToCustomer(createdOrder.customerId.toString(), 'ORDER_CREATED', orderPayload);
      }
    }

    return {
      success: true,
      message: 'Đặt hàng thành công',
      data: {
        id: createdOrder.orderId.toString(),
        orderId: createdOrder.orderId.toString(),
        orderNumber: createdOrder.orderCode,
        orderCode: createdOrder.orderCode,
        storeId: createdOrder.storeId.toString(),
        totalAmount: Number(createdOrder.totalAmount),
        subtotalAmount: Number(createdOrder.subtotalAmount),
        shippingFee: Number(createdOrder.shippingFee),
        discountAmount: Number(createdOrder.discountAmount),
        orderStatus: createdOrder.orderStatus,
        paymentStatus: createdOrder.paymentStatus,
        paymentMethod: createdOrder.paymentMethod,
        customerName: createdOrder.shippingRecipientName,
        customerPhone: createdOrder.shippingPhone,
        deliveryAddress: createdOrder.shippingAddress,
        items: createdOrder.items.map((it: any) => ({
          orderItemId: it.orderItemId.toString(),
          productId: it.productId.toString(),
          productName: it.productNameSnapshot,
          quantity: it.quantity,
          unitPrice: Number(it.finalUnitPrice),
          totalPrice: Number(it.itemSubtotal),
        })),
        createdAt: createdOrder.createdAt,
      },
    };
  }

  async getPodViewUrl(orderIdStr: string, user: any) {
    if (!orderIdStr || !/^\d+$/.test(orderIdStr)) {
      throw new BadRequestException('Mã đơn hàng không hợp lệ');
    }
    const orderId = BigInt(orderIdStr);
    const order = await this.ordersRepo.findOrderById(orderId);
    if (!order) {
      throw new NotFoundException('Đơn hàng không tồn tại');
    }

    // BOLA validation
    if (user.role === 'CUSTOMER') {
      const customerUserId = order.customer?.userId;
      const matchesUserId = customerUserId && customerUserId.toString() === user.userId?.toString();
      const matchesProfileId =
        user.customerProfileId &&
        order.customerId != null &&
        order.customerId.toString() === user.customerProfileId.toString();
      if (!matchesUserId && !matchesProfileId) {
        throw new ForbiddenException('Bạn không có quyền xem thông tin đơn hàng của người khác');
      }
    } else if (user.role === 'STORE_OWNER') {
      if (!user.storeId || order.storeId.toString() !== user.storeId.toString()) {
        throw new ForbiddenException('Đơn hàng không thuộc cửa hàng bạn đang quản lý');
      }
    } else if (!['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(user.role)) {
      throw new ForbiddenException('Bạn không có quyền truy cập thông tin bằng chứng đơn hàng');
    }

    const podRef = order.podImageUrl || order.evidenceImageUrl;
    if (!podRef) {
      throw new NotFoundException('Đơn hàng chưa có ảnh bằng chứng giao hàng (POD)');
    }

    const isDirectStorage = !podRef.startsWith('http://') && !podRef.startsWith('https://');
    let viewUrl = podRef;
    let expiresAt: string;

    if (isDirectStorage && this.objectStorageService) {
      const presigned = await this.objectStorageService.generatePresignedViewUrl(podRef, 900);
      viewUrl = presigned.viewUrl;
      expiresAt = presigned.expiresAt;
    } else {
      expiresAt = new Date(Date.now() + 900 * 1000).toISOString();
    }

    return {
      orderId: order.orderId.toString(),
      orderStatus: order.orderStatus,
      viewUrl,
      expiresAt,
      deliveredAt: order.deliveredAt || null,
      isPrivateStorage: isDirectStorage,
      driver: order.assignedDriver
        ? {
          userId: order.assignedDriver.userId.toString(),
          fullName: order.assignedDriver.fullName,
          phone: order.assignedDriver.phone,
        }
        : null,
    };
  }
}

