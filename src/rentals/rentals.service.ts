import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Inject,
  Optional,
  Logger,
  forwardRef,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RentalsRepository } from './rentals.repository';
import { PrismaService } from '../prisma/prisma.service';
import { CreateRentalOrderDto } from './dto/rentals.dto';
import { CreateStoreRentalDto } from './dto/store-rental.dto';
import { RentalResponseDto } from './dto/rental-response.dto';
import { RentalExtensionDto } from './dto/rental-extension.dto';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { PayOSPayoutService, PayOSPayoutPreDispatchException } from '../payments/payos-payout.service';
import { PaymentsService } from '../payments/payments.service';
import { BillingChargesService } from '../billing-charges/billing-charges.service';
import {
  verifyDepositRefundPayoutEvidence,
  verifyDepositRefundPayoutRejectionEvidence,
} from './deposit-payout-verifier';
import { calculateRentalPricing } from './rental-pricing';
import { invalidateRentalMutationCaches } from './rental-cache-invalidation';
import { toRentalRefundDto, toRentalRefundOperationDto } from './dto/rental-refund-response.dto';
import { EventsGateway } from '../websocket/events.gateway';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class RentalsService {
  private readonly logger = new Logger(RentalsService.name);
  private readonly rentalsRepo: RentalsRepository;

  constructor(
    @Inject(RentalsRepository) repoOrPrisma: RentalsRepository | PrismaService,
    @Optional() private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(PayOSPayoutService) private readonly payosPayoutService?: PayOSPayoutService,
    @Optional() @Inject(forwardRef(() => BillingChargesService)) private readonly billingChargesService?: any,
    @Optional() @Inject(PaymentsService) private readonly paymentsService?: PaymentsService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
    @Optional() @Inject(NotificationsService) private readonly notificationsService?: NotificationsService,
  ) {
    if (repoOrPrisma && ('listAvailablePackages' in repoOrPrisma || 'findRentalById' in repoOrPrisma || 'findDepositRefundById' in repoOrPrisma)) {
      this.rentalsRepo = repoOrPrisma as RentalsRepository;
    } else {
      this.rentalsRepo = new RentalsRepository(repoOrPrisma as PrismaService);
    }
  }

  private async invalidateRentalCaches(
    customerUserId?: string | number | bigint,
    storeId?: string | number | bigint,
  ) {
    if (!this.cacheService) return;
    try {
      const promises: Promise<void>[] = [
        this.cacheService.invalidatePrefix('admin:dashboard:'),
        this.cacheService.invalidatePrefix('admin:operations'),
        // Danh sách cửa hàng hiển thị số nút khả dụng (availableRentalButtonsCount) phải làm mới ngay
        this.cacheService.invalidateKey('stores:active_page1_20'),
      ];
      if (customerUserId != null) {
        const id = customerUserId.toString();
        promises.push(
          this.cacheService.invalidateKey(`customer:dashboard:${id}`),
          this.cacheService.invalidateKey(`customer:rentals:${id}`),
          this.cacheService.invalidateKey(`customer:devices:${id}`),
        );
      }
      if (storeId != null) {
        promises.push(this.cacheService.invalidatePrefix(`dash:store:${storeId.toString()}:`));
        promises.push(this.cacheService.invalidatePrefix(`staff:dashboard:store:${storeId.toString()}:`));
      }
      await Promise.all(promises);
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate rental caches: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  async listAvailablePackages() {
    if (this.cacheService) {
      try {
        const cached = await this.cacheService.get('rentals:available_packages');
        if (cached) return cached;
      } catch {
        // Fallback to repository
      }
    }
    const data = await this.rentalsRepo.listAvailablePackages();
    if (this.cacheService && data) {
      try {
        await this.cacheService.set('rentals:available_packages', data, 60); // 60s TTL
      } catch {
        // Best effort caching
      }
    }
    return data;
  }

  async createRentalContract(customerId: string | number | bigint, dto: CreateRentalOrderDto) {
    const rawCustomerId = BigInt(customerId);
    const rawPackageId = BigInt(dto.packageId);

    const pkg = await this.rentalsRepo.findPackageById(rawPackageId);
    if (!pkg || !pkg.isActive) {
      throw new NotFoundException('Gói thuê nút không tồn tại hoặc đã tạm dừng cung cấp');
    }

    const months = Math.max(1, Math.min(12, Math.floor(Number(dto.monthsRented ?? 1))));
    const pkgButtonQty = Math.max(1, Math.floor(Number((pkg as any).buttonQuantity ?? 1)));
    const buttonQuantity =
      dto.buttonQuantity != null ? Math.floor(Number(dto.buttonQuantity)) : pkgButtonQty;
    const rawPkgDeposit = new Prisma.Decimal(pkg.depositFee || 0);
    if (!rawPkgDeposit.mod(pkgButtonQty).isZero()) {
      throw new BadRequestException(
        `Tiền cọc của gói (${rawPkgDeposit}) không thể chia đều cho ${pkgButtonQty} nút`,
      );
    }
    const perButtonDeposit = rawPkgDeposit.div(pkgButtonQty);
    const contractDepositFee = perButtonDeposit.mul(buttonQuantity);
    const pricing = calculateRentalPricing({
      buttonQuantity,
      months,
      monthlyPackagePrice: 0,
      packageDepositFee: contractDepositFee,
    });

    const rawStoreId = dto.pickupStoreId ?? dto.collectingStoreId;
    let fulfillmentStoreId: bigint | null = null;
    if (rawStoreId !== undefined && rawStoreId !== null && String(rawStoreId).trim() !== '') {
      let parsedStoreId: bigint;
      try {
        parsedStoreId = BigInt(rawStoreId);
      } catch {
        throw new BadRequestException('Mã cửa hàng nhận nút không hợp lệ');
      }
      const store = await this.rentalsRepo.findActiveStoreById(parsedStoreId);
      if (!store || store.status !== 'ACTIVE') {
        throw new BadRequestException('Cửa hàng nhận nút không tồn tại hoặc đang tạm dừng hoạt động');
      }
      if (typeof this.rentalsRepo.countAvailableStoreButtonsForRental === 'function') {
        const availableButtons = await this.rentalsRepo.countAvailableStoreButtonsForRental(parsedStoreId);
        if (availableButtons < buttonQuantity) {
          throw new BadRequestException(
            `Cửa hàng nhận nút hiện chỉ còn ${availableButtons} nút khả dụng (cần ${buttonQuantity} nút). Vui lòng chọn cửa hàng khác.`,
          );
        }
      }
      fulfillmentStoreId = parsedStoreId;
    }

    const paymentMethod: 'PAYOS' | 'CASH_STORE' =
      dto.paymentMethod === 'CASH_STORE' ? 'CASH_STORE' : 'PAYOS';

    if (paymentMethod === 'PAYOS' && contractDepositFee.lt(1000)) {
      throw new BadRequestException(
        'Gói thuê chưa có mức tiền cọc hợp lệ (tối thiểu 1.000đ) để thanh toán chuyển khoản PayOS',
      );
    }

    const startDate = new Date();
    const endDate = null;
    const rentalCode = `RNT-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

    const created = await this.rentalsRepo.createRental({
      rentalCode,
      customerId: rawCustomerId,
      packageId: rawPackageId,
      fulfillmentStoreId,
      paymentMethod,
      recipientName: dto.recipientName?.trim() || null,
      recipientPhone: dto.recipientPhone?.trim() || null,
      deliveryAddress: dto.deliveryAddress?.trim() || null,
      note: dto.note?.trim() || null,
      monthsRented: 1,
      totalRentAmount: 0,
      depositAmount: pricing.depositTotal,
      buttonQuantity,
      depositPerButton: pricing.depositPerButton,
      rentPerButton: pricing.rentPerButton,
      monthlyRentPerButtonSnapshot: pricing.monthlyRentPerButton,
      pricingReviewRequired: false,
      startDate,
      endDate,
      status: 'PENDING_PAYMENT',
      pricing,
    });

    await this.invalidateRentalCaches(created.customer?.userId, fulfillmentStoreId ?? undefined);

    if (paymentMethod === 'CASH_STORE' && created.fulfillmentStoreId) {
      const occurredAt = new Date().toISOString();
      const eventId = `rental-cash-visit-${created.rentalId.toString()}`;
      const storeIdStr = created.fulfillmentStoreId.toString();
      this.eventsGateway?.emitToStore(storeIdStr, 'RENTAL_CASH_VISIT_CREATED', {
        eventId,
        rentalId: created.rentalId.toString(),
        rentalCode: created.rentalCode,
        storeId: storeIdStr,
        paymentMethod: 'CASH_STORE',
        status: created.status,
        totalAmount: Number(created.totalRentAmount || 0),
        occurredAt,
      });
      if ((created as any).fulfillmentStore?.ownerUserId && this.notificationsService) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_CASH_VISIT_CREATED',
            userId: (created as any).fulfillmentStore.ownerUserId,
            rentalCode: created.rentalCode,
            amount: Number(created.totalRentAmount || 0),
            eventId,
            channel: 'IN_APP',
          })
          .catch(() => { });
      }
    } else {
      this.emitRentalBroadcast(
        'RENTAL_CREATED',
        {
          rentalId: created.rentalId.toString(),
          rentalCode: created.rentalCode,
          storeId: created.fulfillmentStoreId ? created.fulfillmentStoreId.toString() : null,
          customerId: created.customerId?.toString() || null,
          status: created.status,
          paymentMethod,
        },
        created.fulfillmentStoreId,
        created.customerId,
      );
    }

    return RentalResponseDto.fromEntity(created);
  }

  private emitRentalBroadcast(
    event: string,
    payload: any,
    storeId?: bigint | string | null,
    customerId?: bigint | string | null,
    includeHardwareOps = false,
  ) {
    try {
      if (storeId) {
        this.eventsGateway?.emitToStore?.(storeId.toString(), event, payload);
      }
      if (customerId) {
        this.eventsGateway?.emitToCustomer?.(customerId.toString(), event, payload);
      }
      this.eventsGateway?.emitToAdmin?.(event, payload);
      this.eventsGateway?.emitToSystemStaff?.(event, payload);
      if (includeHardwareOps) {
        this.eventsGateway?.emitToHardwareOps?.(event, payload);
      }
    } catch { /* Non-fatal WS emit */ }
  }

  async listCustomerRentals(customerId: string | number | bigint) {
    const rawCustomerId = BigInt(customerId);
    const items = await this.rentalsRepo.listCustomerRentals(rawCustomerId);
    return items.map(RentalResponseDto.fromEntity);
  }

  async listCustomerRentalsByUser(user: any) {
    let customerProfileId = user?.customerProfileId;
    if (!customerProfileId && user?.userId) {
      const resolvedId = await this.rentalsRepo.findCustomerProfileIdByUserId(BigInt(user.userId));
      customerProfileId = resolvedId?.toString() ?? null;
    }
    if (!customerProfileId) {
      throw new ForbiddenException('Chỉ tài khoản khách hàng mới có thể xem danh sách nút thuê');
    }
    return this.listCustomerRentals(customerProfileId);
  }

  async listStoreRentals(
    storeIdStr: string,
    user: any,
    query: { page?: number; pageSize?: number; status?: string; paymentMethod?: string } = {},
  ) {
    let storeId: bigint;
    try {
      storeId = BigInt(storeIdStr);
    } catch {
      throw new BadRequestException('Mã cửa hàng không hợp lệ');
    }

    const role = user?.role || user?.roleCode;
    const isAdmin = ['ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN', 'SYSTEM_STAFF'].includes(role);
    if (!isAdmin) {
      const userStoreId = user?.storeId ? BigInt(user.storeId) : null;
      if (!userStoreId || userStoreId !== storeId) {
        throw new ForbiddenException('Bạn không có quyền xem danh sách hợp đồng thuê nút của cửa hàng khác');
      }
    }

    const store = await this.rentalsRepo.findActiveStoreById(storeId);
    if (!store) {
      throw new NotFoundException('Cửa hàng không tồn tại');
    }

    const result = await this.rentalsRepo.listStoreRentals(storeId, query);
    return {
      items: result.items.map(RentalResponseDto.fromEntity),
      pagination: result.pagination,
    };
  }

  private async authorizeRentalAccess(rentalId: bigint, user: any, allowSystemStaffRead = false) {
    const rental = await this.rentalsRepo.findRentalById(rentalId);
    if (!rental) {
      throw new NotFoundException('Hợp đồng thuê không tồn tại');
    }

    const role = user?.role || user?.roleCode;
    const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(role) || (allowSystemStaffRead && role === 'SYSTEM_STAFF');
    if (isAdmin) {
      return { rental, actorType: 'ADMIN' as const, storeId: null };
    }

    // Check Store Owner when accessing rentals of their own store
    const isStoreRole = role === 'STORE_OWNER';
    const userStoreId = user?.storeId ? BigInt(user.storeId) : null;

    if (
      isStoreRole &&
      userStoreId &&
      rental.fulfillmentStoreId != null &&
      BigInt(rental.fulfillmentStoreId) === userStoreId
    ) {
      const store = await this.rentalsRepo.findActiveStoreById(userStoreId);
      if (!store || store.status !== 'ACTIVE') {
        throw new ForbiddenException('Cửa hàng của bạn chưa được kích hoạt hoặc đã tạm dừng hoạt động');
      }

      return { rental, actorType: 'STORE' as const, storeId: userStoreId };
    }

    // Check Customer (also allows STORE_OWNER to access personal rentals rented from another store)
    const currentCustomerProfileId = user?.customerProfileId?.toString();
    const currentUserId = (user?.userId || user?.id || user?.sub)?.toString();

    const isCustomerMatch =
      (rental.customerId != null && rental.customerId.toString() === currentCustomerProfileId) ||
      (currentUserId != null && rental.customer?.userId?.toString() === currentUserId);

    if (isCustomerMatch) {
      return { rental, actorType: 'CUSTOMER' as const, storeId: null };
    }

    if (isStoreRole && userStoreId) {
      if (!rental.fulfillmentStoreId) {
        throw new BadRequestException('Hợp đồng thuê chưa được phân bổ Cửa hàng phụ trách');
      }
      throw new ForbiddenException('Bạn không có quyền truy cập vào hợp đồng của Cửa hàng khác');
    }

    throw new ForbiddenException('Bạn không có quyền truy cập vào hợp đồng thuê này');
  }

  private async verifyRentalOwnership(rentalId: bigint, user: any) {
    const { rental } = await this.authorizeRentalAccess(rentalId, user);
    return rental;
  }

  async getRentalDetail(rentalIdStr: string | bigint, user: any): Promise<RentalResponseDto> {
    const rentalId = BigInt(rentalIdStr);
    const { rental } = await this.authorizeRentalAccess(rentalId, user, true);
    return RentalResponseDto.fromEntity(rental);
  }

  async createRentalPaymentRequest(rentalIdStr: string | bigint, user: any, returnUrl?: string, cancelUrl?: string) {
    const rentalId = BigInt(rentalIdStr);
    const rental = await this.verifyRentalOwnership(rentalId, user);

    if (rental.paymentMethod === 'CASH_STORE') {
      throw new BadRequestException(
        'Hợp đồng thanh toán tiền mặt tại quầy (CASH_STORE) không sử dụng liên kết PayOS',
      );
    }

    if (rental.status !== 'PENDING_PAYMENT') {
      throw new BadRequestException(
        `Chỉ có thể tạo yêu cầu thanh toán PayOS khi hợp đồng đang chờ thanh toán (trạng thái hiện tại: ${rental.status})`,
      );
    }

    if (this.billingChargesService) {
      const initialCharge = await this.rentalsRepo.findInitialChargeByRentalId(rentalId);
      if (initialCharge) {
        return this.billingChargesService.createPayosPaymentRequestForCharge(
          initialCharge.chargeId,
          user,
          returnUrl,
          cancelUrl,
        );
      }
    }

    // Fallback legacy (hợp đồng không có billing charge). Không bao giờ tạo QR thanh toán giả trên production.
    if (process.env.NODE_ENV === 'production') {
      throw new BadRequestException(
        'Hợp đồng chưa có yêu cầu thanh toán hợp lệ. Vui lòng liên hệ hỗ trợ để được tạo lại.',
      );
    }

    const amount = Number(rental.depositAmount || rental.totalRentAmount);
    const txCode = `PAY-RNT-${rental.rentalCode}-${Date.now().toString().slice(-4)}`;
    const paymentLinkId = `pl_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const checkoutUrl = `https://pay.payos.vn/web/${paymentLinkId}`;
    // Số tài khoản giả chỉ dùng cho môi trường dev/test (không phải tài khoản thật)
    const qrCode = `vietqr://pay?bin=970422&acc=0000000000&amount=${amount}&desc=${txCode}`;

    const tx = await this.rentalsRepo.createRentalPaymentTransaction({
      rentalId,
      amount,
      provider: 'PAYOS',
      paymentMethod: 'QR',
      transactionCode: txCode,
      status: 'PENDING',
      paymentLinkId,
      checkoutUrl,
      qrCode,
    });

    return {
      paymentTransactionId: tx.paymentTransactionId.toString(),
      rentalId: rentalId.toString(),
      rentalCode: rental.rentalCode,
      amount,
      transactionCode: txCode,
      paymentLinkId,
      checkoutUrl,
      qrCode,
      status: 'PENDING',
    };
  }

  async extendRentalContract(
    rentalIdStr: string | bigint,
    _dto: RentalExtensionDto,
    user: any,
  ): Promise<any> {
    await this.authorizeRentalAccess(BigInt(rentalIdStr), user);
    throw new BadRequestException(
      'Chức năng gia hạn gói thuê tháng đã được gỡ bỏ. Nút bấm sử dụng theo mô hình chỉ thu tiền cọc.',
    );
  }

  async _legacyExtendRentalContract(
    rentalIdStr: string | bigint,
    dto: RentalExtensionDto,
    user: any,
  ): Promise<any> {
    const rentalId = BigInt(rentalIdStr);
    const { rental, actorType, storeId } = await this.authorizeRentalAccess(rentalId, user);

    if (!['PENDING_HANDOVER', 'ACTIVE', 'EXPIRED'].includes(rental.status)) {
      throw new BadRequestException('Không thể gia hạn hợp đồng thuê đã kết thúc hoặc hủy');
    }

    if (rental.pricingReviewRequired) {
      throw new BadRequestException('RECONCILIATION_REQUIRED: Hợp đồng có chứng từ thu chưa được đối soát');
    }

    const months = dto.additionalMonths ?? 1;

    // P1: Phân nhánh chính sách billingPolicy
    if (rental.billingPolicy === 'STORE_RENT_CUSTOMER_DEPOSIT') {
      if (actorType === 'CUSTOMER') {
        throw new BadRequestException(
          'Hợp đồng thuộc chính sách Cửa hàng chi trả phí thuê (STORE_RENT_CUSTOMER_DEPOSIT). Khách hàng không phải đóng phí gia hạn thuê. Phí duy trì do Store phụ trách.',
        );
      }

      const targetStoreId = rental.fulfillmentStoreId ? BigInt(rental.fulfillmentStoreId) : storeId;
      if (!targetStoreId) {
        throw new BadRequestException('Hợp đồng thuê chưa được phân bổ Cửa hàng phụ trách để tạo nghĩa vụ thanh toán');
      }

      const charge = await this.rentalsRepo.createStoreRentalExtensionObligation(
        rentalId,
        months,
        targetStoreId,
        BigInt(user.userId || user.id || user.sub),
      );

      await this.invalidateRentalCaches(rental.customer?.userId, targetStoreId);

      return {
        rentalId: rentalId.toString(),
        rentalCode: rental.rentalCode,
        status: rental.status,
        billingPolicy: rental.billingPolicy,
        payer: 'STORE',
        storeId: targetStoreId.toString(),
        chargeId: charge.chargeId.toString(),
        chargeCode: charge.chargeCode,
        totalAmount: Number(charge.totalAmount),
        months,
        paymentMethod: charge.paymentMethod,
        message: 'Tạo nghĩa vụ gia hạn phí thuê cho Cửa hàng thành công.',
      };
    }

    // LEGACY_CUSTOMER_RENT: Khách hàng chi trả qua PayOS
    const charge = await this.rentalsRepo.createRentalExtensionCharge(
      rentalId,
      months,
      BigInt(user.userId || user.id || user.sub),
    );

    await this.invalidateRentalCaches(rental.customer?.userId, rental.fulfillmentStoreId);

    return {
      rentalId: rentalId.toString(),
      rentalCode: rental.rentalCode,
      status: rental.status,
      billingPolicy: rental.billingPolicy,
      payer: 'CUSTOMER',
      chargeId: charge.chargeId.toString(),
      chargeCode: charge.chargeCode,
      totalAmount: Number(charge.totalAmount),
      months,
      paymentMethod: charge.paymentMethod,
      message: 'Tạo yêu cầu gia hạn thành công. Vui lòng thanh toán để cộng thời hạn thuê.',
    };
  }

  async adjustRentalDurationAdmin(
    rentalIdStr: string | bigint,
    additionalDays: number,
    reason: string,
    adminUser: any,
  ) {
    const rentalId = BigInt(rentalIdStr);
    const rental = await this.rentalsRepo.findRentalById(rentalId);
    if (!rental) throw new NotFoundException('Không tìm thấy hợp đồng thuê');

    if (!reason || reason.trim().length === 0) {
      throw new BadRequestException('Lý do điều chỉnh thời hạn thuê là bắt buộc');
    }

    const result = await this.rentalsRepo.adjustRentalDurationAdminTx(
      rentalId,
      additionalDays,
      reason,
      adminUser,
    );
    await this.invalidateRentalCaches(rental.customer?.userId, rental.fulfillmentStoreId);
    this.emitRentalBroadcast(
      'RENTAL_UPDATED',
      { rentalId: rentalId.toString(), rentalCode: rental.rentalCode, additionalDays, reason },
      rental.fulfillmentStoreId,
      rental.customerId,
    );
    return result;
  }

  async requestRentalReturn(rentalIdStr: string | bigint, user: any): Promise<RentalResponseDto> {
    const rentalId = BigInt(rentalIdStr);
    const rental = await this.verifyRentalOwnership(rentalId, user);
    if (!['ACTIVE', 'EXPIRED', 'TERMINATED'].includes(rental.status) || !rental.buttons?.length) {
      throw new BadRequestException('Chỉ có thể gửi yêu cầu trả nút sau khi đã nhận bàn giao thiết bị');
    }
    const eligibleButton = rental.buttons.find((b: any) => b.inventoryState === 'IN_CUSTOMER_CUSTODY');
    if (!eligibleButton) {
      throw new BadRequestException('Thiết bị chưa ở trạng thái khách hàng đang giữ để hoàn trả');
    }
    await this.rentalsRepo.createReturnRequestTx(rentalId, eligibleButton.buttonId);
    const updated = await this.rentalsRepo.findRentalById(rentalId);
    await this.invalidateRentalCaches(rental.customer?.userId, rental.fulfillmentStoreId);
    this.emitRentalBroadcast(
      'RENTAL_RETURN_REQUESTED',
      {
        rentalId: rentalId.toString(),
        rentalCode: rental.rentalCode,
        buttonId: eligibleButton.buttonId.toString(),
        storeId: rental.fulfillmentStoreId?.toString() || null,
        customerId: rental.customerId?.toString() || null,
      },
      rental.fulfillmentStoreId,
      rental.customerId,
      true,
    );
    return RentalResponseDto.fromEntity(updated);
  }

  async cancelRentalBeforeHandover(
    rentalIdStr: string | bigint,
    user: any,
    reason?: string,
  ) {
    if (!rentalIdStr || !/^\d+$/.test(String(rentalIdStr))) {
      throw new BadRequestException('Mã hợp đồng thuê không hợp lệ');
    }
    const rentalId = BigInt(rentalIdStr);
    const role = user?.role || user?.roleCode;
    const isAdmin = ['ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(role);
    const rawUserId = user?.userId || user?.id || user?.sub;
    const customerProfileId = user?.customerProfileId ? BigInt(user.customerProfileId) : null;

    if (!isAdmin && !customerProfileId && !rawUserId) {
      throw new ForbiddenException('Bạn không có quyền hủy hợp đồng thuê này');
    }

    const res = await this.rentalsRepo.cancelRentalBeforeHandoverTx(
      rentalId,
      {
        userId: rawUserId ? BigInt(rawUserId) : null,
        customerProfileId,
        isAdmin,
      },
      reason,
    );

    if (res.cancelledLinkIds && res.cancelledLinkIds.length > 0) {
      await this.paymentsService?.cancelRemotePayosLinksBestEffort?.(
        res.cancelledLinkIds,
        reason || 'Hủy hợp đồng thuê trước khi bàn giao thiết bị',
      );
    }

    const finalDepositRefund = res.depositRefund;

    await this.invalidateRentalCaches(res.rental?.customer?.userId, res.rental?.fulfillmentStoreId);

    if (!res.alreadyCancelled && res.rental) {
      const occurredAt = new Date().toISOString();
      const eventId = `rental-cancelled-${res.rental.rentalId?.toString()}`;
      const cancelPayload = {
        eventId,
        rentalId: res.rental.rentalId?.toString(),
        rentalCode: res.rental.rentalCode,
        storeId: res.rental.fulfillmentStoreId ? res.rental.fulfillmentStoreId.toString() : null,
        paymentMethod: (res.rental as any).paymentMethod || 'PAYOS',
        status: 'CANCELLED',
        totalAmount: Number(res.rental.totalRentAmount || 0),
        refundAmount: finalDepositRefund ? Number(finalDepositRefund.amount || 0) : 0,
        refundStatus: finalDepositRefund?.status ?? null,
        occurredAt,
      };
      if (res.rental.customerId) {
        this.eventsGateway?.emitToCustomer(res.rental.customerId.toString(), 'RENTAL_CANCELLED', cancelPayload);
      }
      if (res.rental.fulfillmentStoreId) {
        this.eventsGateway?.emitToStore(res.rental.fulfillmentStoreId.toString(), 'RENTAL_CANCELLED', cancelPayload);
      }
      this.eventsGateway?.emitToAdmin?.('RENTAL_CANCELLED', cancelPayload);
      if (res.rental?.customer?.userId && this.notificationsService && finalDepositRefund) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_CANCELLED',
            userId: res.rental.customer.userId,
            rentalCode: res.rental.rentalCode,
            amount: Number(finalDepositRefund.amount || 0),
            eventId,
            channel: 'IN_APP',
          })
          .catch(() => { });
      }
      if ((res.rental as any).fulfillmentStore?.ownerUserId && this.notificationsService) {
        await this.notificationsService
          .createAndDispatchNotification({
            userId: (res.rental as any).fulfillmentStore.ownerUserId,
            type: 'RENTAL_CANCELLED',
            title: finalDepositRefund
              ? 'Khách hủy đơn thuê đã thanh toán — Cần hoàn tiền cọc'
              : 'Khách hủy đơn đăng ký thuê nút (chưa thanh toán)',
            body: finalDepositRefund
              ? `Hợp đồng ${res.rental.rentalCode} đã bị hủy trước bàn giao. Khoản cần hoàn cọc: ${Number(finalDepositRefund.amount || 0).toLocaleString('vi-VN')}đ.`
              : `Hợp đồng ${res.rental.rentalCode} đã bị hủy trước khi thanh toán; không phát sinh hoàn tiền.`,
            data: {
              referenceType: 'RENTAL',
              referenceId: res.rental.rentalId?.toString(),
              rentalId: res.rental.rentalId?.toString(),
              rentalCode: res.rental.rentalCode,
              storeId: res.rental.fulfillmentStoreId ? res.rental.fulfillmentStoreId.toString() : null,
              refundId: finalDepositRefund?.refundId ? finalDepositRefund.refundId.toString() : null,
              refundAmount: finalDepositRefund ? Number(finalDepositRefund.amount || 0) : 0,
              refundStatus: finalDepositRefund?.status ?? null,
              channel: 'IN_APP',
            },
            idempotencyKey: `notif:${eventId}:${(res.rental as any).fulfillmentStore.ownerUserId}:IN_APP`,
          })
          .catch(() => { });
      }
    }

    return {
      rental: RentalResponseDto.fromEntity(res.rental),
      depositRefund: finalDepositRefund ? toRentalRefundDto(finalDepositRefund) : null,
      alreadyCancelled: res.alreadyCancelled,
    };
  }

  async assignFulfillmentAndDevicesAdmin(
    rentalIdStr: string | bigint,
    dto: { fulfillmentStoreId: string | number | bigint; buttonIds: Array<string | number | bigint>; notes?: string },
    adminUser: any,
  ) {
    const rentalId = BigInt(rentalIdStr);
    const fulfillmentStoreId = BigInt(dto.fulfillmentStoreId);
    const buttonIds = (dto.buttonIds || []).map((id) => BigInt(id));

    if (buttonIds.length === 0) {
      throw new BadRequestException('Danh sách mã nút bấm (buttonIds) không được rỗng');
    }

    const updated = await this.rentalsRepo.assignFulfillmentAndDevicesAdminTx(
      rentalId,
      fulfillmentStoreId,
      buttonIds,
      adminUser,
    );

    await this.invalidateRentalCaches(updated?.customer?.userId, fulfillmentStoreId);
    this.emitRentalBroadcast(
      'RENTAL_UPDATED',
      {
        rentalId: rentalId.toString(),
        fulfillmentStoreId: fulfillmentStoreId.toString(),
        buttonIds: buttonIds.map((id) => id.toString()),
      },
      fulfillmentStoreId,
      updated?.customerId,
      true,
    );
    return RentalResponseDto.fromEntity(updated);
  }

  async activateRental(rentalId: string | number | bigint, actor?: any) {
    const rawRentalId = BigInt(rentalId);
    const rental = await this.rentalsRepo.findRentalById(rawRentalId);
    if (!rental) throw new NotFoundException('Không tìm thấy hợp đồng thuê');

    if (rental.status !== 'PENDING_HANDOVER' && rental.status !== 'ACTIVE') {
      throw new BadRequestException('Hợp đồng phải ở trạng thái PENDING_HANDOVER và được gán thiết bị trước khi kích hoạt');
    }

    await this.invalidateRentalCaches(rental.customer?.userId, rental.fulfillmentStoreId);

    if (rental.status === 'ACTIVE') {
      return RentalResponseDto.fromEntity(rental);
    }

    return this.handoverRental(rawRentalId, actor || { role: 'SYSTEM' });
  }

  async listAllRentalsAdmin(query: { page?: number; pageSize?: number; status?: string; pricingReviewRequired?: boolean }) {
    const page = Number(query.page ?? 1);
    const pageSize = Number(query.pageSize ?? 20);
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pageSize) || page < 1 || pageSize < 1 || pageSize > 100 || (page - 1) * pageSize > 1_000_000) {
      throw new BadRequestException('Invalid pagination or offset');
    }
    const skip = (page - 1) * pageSize;

    const { total, items } = await this.rentalsRepo.listAllRentalsAdmin({
      skip,
      take: pageSize,
      status: query.status,
      pricingReviewRequired: query.pricingReviewRequired,
    });

    return {
      items: items.map(RentalResponseDto.fromEntity),
      total,
      page,
      pageSize,
    };
  }

  async updateRentalStatusAdmin(rentalIdStr: string | bigint, status: string): Promise<RentalResponseDto> {
    const rentalId = BigInt(rentalIdStr);
    const rental = await this.rentalsRepo.findRentalById(rentalId);
    if (!rental) {
      throw new NotFoundException('Không tìm thấy hợp đồng thuê');
    }

    if (status === 'CANCELLED' && ['PENDING_PAYMENT', 'PENDING_HANDOVER'].includes(rental.status)) {
      const res = await this.cancelRentalBeforeHandover(
        rentalIdStr,
        { role: 'ADMIN' },
        'Admin hủy hợp đồng thuê trước khi bàn giao thiết bị',
      );
      return res.rental;
    }

    const ALLOWED_ADMIN_STATUS_TRANSITIONS: Record<string, string[]> = {
      PENDING_PAYMENT: ['CANCELLED'],
      PENDING_HANDOVER: ['CANCELLED'],
      ACTIVE: ['TERMINATED'],
      EXPIRED: ['TERMINATED'],
    };
    const allowed = ALLOWED_ADMIN_STATUS_TRANSITIONS[rental.status] || [];
    if (!allowed.includes(status)) {
      throw new BadRequestException(
        `Chuyển đổi trạng thái từ ${rental.status} sang ${status} không được phép.`
      );
    }

    const updated = await this.rentalsRepo.updateRentalStatus(rentalId, status);
    await this.invalidateRentalCaches(rental.customer?.userId);
    this.emitRentalBroadcast(
      `RENTAL_${status}`,
      { rentalId: rentalId.toString(), rentalCode: rental.rentalCode, status },
      rental.fulfillmentStoreId,
      rental.customerId,
      true,
    );
    return RentalResponseDto.fromEntity(updated);
  }

  async createReturnRequest(
    rentalIdStr: string | bigint,
    buttonIdStr: string | bigint,
    user: any,
  ) {
    const rentalId = BigInt(rentalIdStr);
    const buttonId = BigInt(buttonIdStr);

    const rental = await this.verifyRentalOwnership(rentalId, user);
    const buttonBelongs = rental.buttons?.some((b: any) => b.buttonId.toString() === buttonId.toString());
    if (!buttonBelongs && rental.buttons && rental.buttons.length > 0) {
      throw new BadRequestException('Nút bấm không thuộc hợp đồng thuê này');
    }

    const createdReturn = await this.rentalsRepo.createReturnRequestTx(rentalId, buttonId);
    await this.invalidateRentalCaches(rental.customer?.userId);
    const returnDto = {
      returnId: String(createdReturn.returnId), returnCode: createdReturn.returnCode,
      rentalId: String(rentalId), buttonId: String(buttonId), status: createdReturn.status, createdAt: createdReturn.createdAt
    };
    this.emitRentalBroadcast('RENTAL_RETURN_REQUESTED', returnDto, rental.fulfillmentStoreId, rental.customerId, true);
    return returnDto;
  }

  /**
   * Customer submits a return request directly from a device detail screen (`POST /api/v1/devices/:id/return-requests`).
   */
  async createDeviceReturnRequest(deviceIdentifier: string, user: any) {
    const rawUserId = user?.userId || user?.id || user?.sub;
    if (!rawUserId) {
      throw new ForbiddenException('Thiếu thông tin người dùng xác thực');
    }
    const { createdReturn, customerUserId, targetStoreId } =
      await this.rentalsRepo.createDeviceReturnRequestTx(deviceIdentifier, BigInt(rawUserId));
    await this.invalidateRentalCaches(customerUserId, targetStoreId);
    if (this.cacheService && customerUserId) {
      await this.cacheService.invalidateKey(`customer:devices:${customerUserId.toString()}`).catch(() => { });
    }
    const dto = {
      returnId: String(createdReturn.returnId),
      returnCode: createdReturn.returnCode,
      rentalId: createdReturn.rentalId != null ? String(createdReturn.rentalId) : null,
      buttonId: String(createdReturn.buttonId),
      deviceId: createdReturn.button?.deviceId || null,
      status: createdReturn.status,
      createdAt: createdReturn.createdAt,
    };
    this.emitRentalBroadcast('RENTAL_RETURN_REQUESTED', dto, targetStoreId, user?.customerProfileId, true);
    return dto;
  }

  async listReturnRequests(user: any, query?: { status?: string; search?: string; page?: any; pageSize?: any; limit?: any }) {
    if (!user) throw new ForbiddenException('Thiếu thông tin người dùng');
    const isPlatformOps = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF'].includes(user.role);
    let scopedStoreId: bigint | undefined;

    if (!isPlatformOps) {
      if (user.role !== 'STORE_OWNER' || !user.storeId) {
        throw new ForbiddenException('Bạn không có quyền xem danh sách phiếu trả nút');
      }
      scopedStoreId = BigInt(user.storeId);
    }

    const rawPage = Number(query?.page);
    const rawPageSize = Number(query?.pageSize) || Number(query?.limit);
    const page = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(500, rawPage) : 1;
    const pageSize = Number.isSafeInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(100, rawPageSize) : 20;
    const skip = (page - 1) * pageSize;

    const { items, total } = await this.rentalsRepo.listReturnRequestsPaginated({
      storeId: scopedStoreId,
      status: query?.status || 'ALL',
      search: query?.search,
      skip,
      take: pageSize,
    });

    const mapped = items.map((r: any) => {
      const storeMeta = r.button?.custodyStore || r.rental?.fulfillmentStore || r.button?.store || null;
      const refund = Array.isArray(r.refunds) && r.refunds[0] ? r.refunds[0] : null;
      return {
        returnId: String(r.returnId),
        returnCode: r.returnCode,
        rentalId: r.rentalId != null ? String(r.rentalId) : null,
        rentalCode: r.rental?.rentalCode || null,
        rentalStatus: r.rental?.status || null,
        buttonId: String(r.buttonId),
        deviceId: r.button?.deviceId || null,
        buttonCode: r.button?.buttonCode || null,
        customName: r.button?.buttonName || null,
        inventoryState: r.button?.inventoryState || null,
        status: r.status,
        inspectionNote: r.inspectionNote || null,
        receivedAt: r.receivedAt || null,
        inspectedAt: r.inspectedAt || null,
        createdAt: r.createdAt,
        customerName: r.rental?.customer?.user?.fullName || r.button?.customer?.user?.fullName || null,
        customerPhone: r.rental?.customer?.user?.phone || r.button?.customer?.user?.phone || null,
        store: storeMeta
          ? {
            storeId: String(storeMeta.storeId),
            name: storeMeta.name,
            code: storeMeta.code,
          }
          : null,
        depositAmount: r.rental?.depositPerButton !== undefined ? Number(r.rental.depositPerButton) : null,
        depositRefund: refund
          ? (() => {
            const refundAmt = Number(refund.amount || 0);
            const dedAmt = Number(refund.deductionAmount || 0);
            const gross = refundAmt + dedAmt;
            const deductionPercent = gross > 0 ? Math.round((dedAmt * 100) / gross) : 0;
            const refundPercent = gross > 0 ? Math.max(0, 100 - deductionPercent) : 100;
            const damageCondition =
              deductionPercent === 0 ? 'GOOD' : deductionPercent <= 30 ? 'MINOR_DAMAGE' : 'SEVERE_DAMAGE';
            return {
              refundId: String(refund.refundId),
              refundCode: refund.refundCode,
              status: refund.status,
              refundAmount: refundAmt,
              deductionAmount: dedAmt,
              deductionPercent,
              refundPercent,
              damageCondition,
            };
          })()
          : null,
      };
    });

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      items: mapped,
      pagination: {
        page,
        pageSize,
        totalItems: total,
        totalPages,
      },
    };
  }

  async confirmReturnReceipt(
    returnIdStr: string | bigint,
    user: any,
    inspectionNote?: string,
    options?: {
      condition?: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE';
      deductionPercent?: number;
      autoPayout?: boolean;
    },
  ) {
    const returnId = BigInt(returnIdStr);
    const result = await this.rentalsRepo.confirmReturnReceiptTx(
      returnId,
      user,
      inspectionNote,
      options,
    );

    const finalRefund = result.depositRefund;
    const autoPayoutStatus: string = finalRefund?.status || 'NO_DEPOSIT';

    let notifyRental: any = null;
    try {
      const rentalId = result.depositRefund?.rentalId;
      notifyRental = rentalId ? await this.rentalsRepo.findRentalById(rentalId) : null;
      if (this.cacheService) {
        await invalidateRentalMutationCaches(this.cacheService, notifyRental?.customer?.userId, [
          result.button?.custodyStoreId,
          notifyRental?.fulfillmentStoreId,
        ]);
        if (typeof this.cacheService.invalidatePrefix === 'function') {
          await this.cacheService.invalidatePrefix('devices:');
        }
      }
    } catch { /* Post-commit best effort. */ }

    const returnDto = {
      returnId: String(result.returnId), status: result.status, movementLogged: result.movementLogged,
      rentalCompleted: result.rentalCompleted,
      autoPayoutStatus,
      button: {
        buttonId: String(result.button.buttonId),
        status: result.button.status,
        customerId: result.button.customerId?.toString() ?? null,
        rentalId: result.button.rentalId?.toString() ?? null,
        custodyStoreId: result.button.custodyStoreId?.toString() ?? null,
        inventoryState: result.button.inventoryState,
        canOrder: result.button.canOrder,
      },
      depositRefund: finalRefund ? toRentalRefundDto(finalRefund) : null
    };
    this.emitRentalBroadcast(
      'RENTAL_RETURN_CONFIRMED',
      returnDto,
      notifyRental?.fulfillmentStoreId ?? result.button?.custodyStoreId,
      notifyRental?.customerId ?? finalRefund?.customerId,
      true,
    );
    if (autoPayoutStatus === 'REFUNDED') {
      this.emitRentalBroadcast(
        'RENTAL_REFUNDED',
        returnDto.depositRefund || returnDto,
        notifyRental?.fulfillmentStoreId ?? result.button?.custodyStoreId,
        notifyRental?.customerId ?? finalRefund?.customerId,
      );
    }
    return returnDto;
  }

  async approveDepositRefund(
    refundIdStr: string | bigint,
    adminUser: any,
  ) {
    const refundId = BigInt(refundIdStr);
    const result = await this.rentalsRepo.approveDepositRefundTx(refundId, adminUser);
    await this.invalidateRefundCaches(refundId);
    const dto = toRentalRefundOperationDto(result);
    this.emitRentalBroadcast(
      'RENTAL_REFUND_UPDATED',
      dto,
      (result as any)?.rental?.fulfillmentStoreId,
      (result as any)?.customerId,
    );
    return dto;
  }

  async reconcileDepositRefundPayout(
    refundIdStr: string | bigint,
    actor?: any,
    manualProviderReferenceId?: string,
  ) {
    const refundId = BigInt(refundIdStr);
    const refund = await this.rentalsRepo.findDepositRefundById(refundId);
    if (!refund) throw new NotFoundException('Yêu cầu hoàn cọc không tồn tại');

    if (refund.status === 'REFUNDED') {
      return toRentalRefundOperationDto({ alreadyConfirmed: true, refund });
    }

    if (refund.status !== 'PENDING_PAYOUT') {
      throw new BadRequestException(`Yêu cầu hoàn cọc không ở trạng thái PENDING_PAYOUT (hiện tại: ${refund.status})`);
    }

    // P0 Invariant: Khi admin cung cấp mã manualProviderReferenceId, ƯU TIÊN DÙNG MÃ ĐÓ để đối soát.
    // Nếu admin không truyền mã mới, dùng mã đã lưu trong DB (refund.providerReferenceId).
    const providerRef = (manualProviderReferenceId?.trim() || refund.providerReferenceId)?.trim();
    if (!providerRef) {
      throw new BadRequestException('Yêu cầu hoàn cọc chưa có mã tham chiếu giao dịch chi trả (providerReferenceId). Vui lòng cung cấp mã payout ID thật từ PayOS để đối soát.');
    }

    if (!this.payosPayoutService) {
      throw new BadRequestException('Dịch vụ chi hộ PayOSPayoutService chưa sẵn sàng để đối soát');
    }

    let payoutInfo: any;
    try {
      payoutInfo = await this.payosPayoutService.getPayout(providerRef);
    } catch (err: any) {
      if (
        process.env.PAYOS_PAYOUT_DELEGATE_TO_WORKER === 'true' &&
        err instanceof PayOSPayoutPreDispatchException
      ) {
        return {
          success: false,
          status: refund.status,
          message: 'Đang chờ Worker IP tĩnh (Node-3) đối soát giao dịch hoàn cọc với PayOS.',
          data: toRentalRefundDto(refund),
        };
      }
      throw err;
    }

    if (!payoutInfo || payoutInfo.code !== '00') {
      throw new BadRequestException(`Không tìm thấy hoặc không thể tra cứu giao dịch chi trả trên cổng thanh toán: ${payoutInfo?.desc || 'Lỗi không xác định'}`);
    }

    const verification = verifyDepositRefundPayoutEvidence(payoutInfo.data, {
      ...refund,
      providerReferenceId: providerRef,
    });
    if (!verification.isVerified) {
      const rejection = verifyDepositRefundPayoutRejectionEvidence(payoutInfo.data, {
        ...refund,
        providerReferenceId: providerRef,
      });
      if (rejection.isVerified) {
        const rollback = await this.rentalsRepo.failDepositRefundPayoutTx(
          refundId,
          rejection.reason || 'PAYOUT_REJECTED',
          actor,
        );
        await this.invalidateRefundCaches(refundId);
        const failedData = rollback?.refund ? toRentalRefundDto(rollback.refund) : toRentalRefundDto(refund);
        this.emitRentalBroadcast('RENTAL_REFUND_UPDATED', failedData, (refund as any)?.rental?.fulfillmentStoreId, refund?.customerId);
        return {
          success: false,
          status: 'FAILED',
          message: `${rejection.reason}. Đã hoàn tác quỹ dự phòng về số dư cọc giữ (held_amount).`,
          data: failedData,
        };
      }
      if (verification.reason?.includes('chưa hoàn tất')) {
        return {
          success: false,
          status: refund.status,
          message: `${verification.reason}. Tiền cọc tiếp tục được giữ an toàn ở quỹ dự phòng (refund_reserved_amount).`,
          data: toRentalRefundDto(refund),
        };
      }
      throw new BadRequestException(verification.reason);
    }

    const result = await this.rentalsRepo.confirmDepositRefundPayoutTx(refundId, verification.providerRef, actor);
    await this.invalidateRefundCaches(refundId);
    const opDto = toRentalRefundOperationDto(result);
    this.emitRentalBroadcast('RENTAL_REFUNDED', opDto, (refund as any)?.rental?.fulfillmentStoreId, refund?.customerId);
    return opDto;
  }

  async processPayoutWebhook(body: any): Promise<{ handled: boolean; status?: string }> {
    const payoutData = body?.data || body;
    const txList = Array.isArray(payoutData?.transactions) ? payoutData.transactions : [];
    const candidateRefs = Array.from(
      new Set(
        [
          payoutData?.id,
          payoutData?.referenceId,
          payoutData?.reference,
          ...txList.map((t: any) => t?.referenceId || t?.reference || t?.id),
        ]
          .filter(Boolean)
          .map((v) => String(v).trim()),
      ),
    );
    if (candidateRefs.length === 0) {
      return { handled: false };
    }

    const prisma = (this.rentalsRepo as any)?.prisma;
    if (!prisma?.depositRefund?.findFirst) {
      return { handled: false };
    }
    const refund = await prisma.depositRefund.findFirst({
      where: {
        OR: [
          { providerReferenceId: { in: candidateRefs } },
          { refundCode: { in: candidateRefs } },
        ],
      },
    });
    if (!refund) {
      return { handled: false };
    }
    if (refund.status === 'REFUNDED' || refund.status === 'FAILED') {
      return { handled: true, status: refund.status };
    }

    const verification = verifyDepositRefundPayoutEvidence(payoutData, refund);
    if (verification.isVerified) {
      await this.rentalsRepo.confirmDepositRefundPayoutTx(refund.refundId, verification.providerRef);
      await this.invalidateRefundCaches(refund.refundId);
      this.emitRentalBroadcast('RENTAL_REFUNDED', { refundId: refund.refundId.toString(), status: 'REFUNDED' }, null, refund.customerId);
      return { handled: true, status: 'REFUNDED' };
    }

    const rejection = verifyDepositRefundPayoutRejectionEvidence(payoutData, refund);
    if (rejection.isVerified) {
      await this.rentalsRepo.failDepositRefundPayoutTx(refund.refundId, rejection.reason || 'PAYOUT_WEBHOOK_FAILED');
      await this.invalidateRefundCaches(refund.refundId);
      this.emitRentalBroadcast('RENTAL_REFUND_UPDATED', { refundId: refund.refundId.toString(), status: 'FAILED' }, null, refund.customerId);
      return { handled: true, status: 'FAILED' };
    }

    return { handled: true, status: refund.status };
  }

  private async invalidateRefundCaches(refundId: bigint) {
    if (!this.cacheService) return;
    try {
      const refund = await this.rentalsRepo.findDepositRefundById(refundId);
      await invalidateRentalMutationCaches(this.cacheService, refund?.customer?.userId);
    } catch { /* Never turn a committed refund into an HTTP failure. */ }
  }

  async confirmDepositRefundPayout(
    refundIdStr: string | bigint,
    actor?: any,
    manualProviderReferenceId?: string,
  ) {
    return this.reconcileDepositRefundPayout(refundIdStr, actor, manualProviderReferenceId);
  }

  async handoverRental(
    rentalIdStr: string | bigint,
    user: any,
    handoverDate?: Date,
  ) {
    const rentalId = BigInt(rentalIdStr);
    const result = await this.rentalsRepo.handoverRentalButtonsTx(rentalId, user, handoverDate);
    const rental = await this.rentalsRepo.findRentalById(rentalId);
    await this.invalidateRentalCaches(rental?.customer?.userId, rental?.fulfillmentStoreId);
    if (rental) {
      const occurredAt = new Date().toISOString();
      const eventId = `rental-handover-${rental.rentalId?.toString()}`;
      const handoverPayload = {
        eventId,
        rentalId: rental.rentalId?.toString(),
        rentalCode: rental.rentalCode,
        storeId: rental.fulfillmentStoreId ? rental.fulfillmentStoreId.toString() : null,
        paymentMethod: (rental as any).paymentMethod || 'PAYOS',
        status: rental.status,
        totalAmount: Number(rental.totalRentAmount || 0),
        effectiveExpiresAt: rental.effectiveExpiresAt ?? null,
        occurredAt,
      };
      if (rental.customerId) {
        this.eventsGateway?.emitToCustomer(rental.customerId.toString(), 'RENTAL_HANDOVER_COMPLETED', handoverPayload);
      }
      if (rental.fulfillmentStoreId) {
        this.eventsGateway?.emitToStore(rental.fulfillmentStoreId.toString(), 'RENTAL_HANDOVER_COMPLETED', handoverPayload);
      }
      if (rental.customer?.userId && this.notificationsService) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_ACTIVATED',
            userId: rental.customer.userId,
            rentalCode: rental.rentalCode,
            expiresAt: rental.effectiveExpiresAt ?? undefined,
            eventId,
            channel: 'IN_APP',
          })
          .catch(() => { });
      }
      if ((rental as any).fulfillmentStore?.ownerUserId && this.notificationsService) {
        await this.notificationsService
          .dispatchRentalEventNotification({
            eventType: 'RENTAL_HANDOVER_COMPLETED',
            userId: (rental as any).fulfillmentStore.ownerUserId,
            rentalCode: rental.rentalCode,
            eventId,
            channel: 'IN_APP',
          })
          .catch(() => { });
      }
    }
    return result;
  }

  async createStoreRental(storeIdStr: string, dto: CreateStoreRentalDto, user: any) {
    let storeId: bigint;
    let rawPackageId: bigint;
    try {
      storeId = BigInt(storeIdStr);
      rawPackageId = BigInt(dto.packageId);
    } catch {
      throw new BadRequestException('Mã cửa hàng hoặc gói thuê không hợp lệ');
    }
    if (!user?.userId) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ');
    }
    const actorUserId = BigInt(user.userId);

    await this.rentalsRepo.verifyStoreRentalActorAccess(storeId, actorUserId);

    let parsedCustomerId: bigint | undefined;
    if (dto.customerId != null && String(dto.customerId).trim() !== '') {
      try {
        parsedCustomerId = BigInt(String(dto.customerId).trim());
        if (parsedCustomerId <= 0n) {
          throw new Error('non-positive');
        }
      } catch {
        throw new BadRequestException('Mã khách hàng không hợp lệ');
      }
    }

    const customer = await this.rentalsRepo.ensureStoreRentalCustomerProfile({
      storeId,
      customerId: parsedCustomerId,
      customerPhone: dto.customerPhone,
      customerEmail: dto.customerEmail,
    });

    const pkg = await this.rentalsRepo.findPackageById(rawPackageId);
    if (!pkg || !pkg.isActive) {
      throw new NotFoundException('Gói thuê nút không tồn tại hoặc đã tạm dừng cung cấp');
    }

    const pkgButtonQty = Math.max(1, Math.floor(Number((pkg as any).buttonQuantity ?? 1)));
    const buttonQuantity =
      dto.buttonQuantity != null ? Math.floor(Number(dto.buttonQuantity)) : pkgButtonQty;
    const rawPkgDeposit = new Prisma.Decimal(pkg.depositFee || 0);
    if (!rawPkgDeposit.mod(pkgButtonQty).isZero()) {
      throw new BadRequestException(
        `Tiền cọc của gói (${rawPkgDeposit}) không thể chia đều cho ${pkgButtonQty} nút`,
      );
    }
    const perButtonDeposit = rawPkgDeposit.div(pkgButtonQty);
    const contractDepositFee = perButtonDeposit.mul(buttonQuantity);
    const pricing = calculateRentalPricing({
      buttonQuantity,
      months: 1,
      monthlyPackagePrice: 0,
      packageDepositFee: contractDepositFee,
    });

    if ((dto as any).paymentMethod && (dto as any).paymentMethod !== 'CASH_STORE') {
      throw new BadRequestException(
        'Cửa hàng chỉ hỗ trợ thu tiền mặt tại quầy (CASH_STORE) và cấn trừ ví cửa hàng',
      );
    }
    const paymentMethod = 'CASH_STORE' as const;

    const walletBalance = await this.rentalsRepo.getStoreWalletBalance(storeId);
    if (walletBalance < Number(pricing.depositTotal)) {
      throw new BadRequestException(
        'Số dư khả dụng ví cửa hàng không đủ để cấn trừ tiền cọc thu tại quầy',
      );
    }

    const startDate = new Date();
    const rentalCode = `RNT-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

    const created = await this.rentalsRepo.createRental({
      rentalCode,
      customerId: customer.customerId,
      packageId: rawPackageId,
      fulfillmentStoreId: storeId,
      paymentMethod,
      recipientName: dto.recipientName?.trim() || customer.user?.fullName || null,
      recipientPhone: dto.recipientPhone?.trim() || customer.phone || customer.user?.phone || null,
      deliveryAddress: dto.deliveryAddress?.trim() || null,
      note: dto.note?.trim() || null,
      monthsRented: 1,
      totalRentAmount: 0,
      depositAmount: pricing.depositTotal,
      buttonQuantity,
      depositPerButton: pricing.depositPerButton,
      rentPerButton: pricing.rentPerButton,
      monthlyRentPerButtonSnapshot: pricing.monthlyRentPerButton,
      pricingReviewRequired: false,
      startDate,
      endDate: null,
      status: 'PENDING_PAYMENT',
      pricing,
      policy: 'STORE_RENT_CUSTOMER_DEPOSIT',
    });

    const settled = await this.rentalsRepo.collectCounterCashForStoreRentalTx(
      storeId,
      created.rentalId,
      actorUserId,
    );
    await this.invalidateRentalCaches(customer.userId, storeId);
    const occurredAt = new Date().toISOString();
    const rentalDto = RentalResponseDto.fromEntity(settled.rental);
    const eventPayload = {
      eventId: `store-rental-created-${created.rentalId.toString()}`,
      rentalId: created.rentalId.toString(),
      rentalCode: created.rentalCode,
      storeId: storeIdStr,
      paymentMethod: 'CASH_STORE',
      paymentStatus: 'PAID',
      status: 'PENDING_HANDOVER',
      depositAmount: Number(pricing.depositTotal),
      totalAmount: Number(pricing.depositTotal),
      occurredAt,
    };
    this.eventsGateway?.emitToStore(storeIdStr, 'RENTAL_CREATED', eventPayload);
    this.eventsGateway?.emitToStore(storeIdStr, 'RENTAL_PAID', eventPayload);
    this.eventsGateway?.emitToCustomer(customer.customerId.toString(), 'RENTAL_CREATED', eventPayload);
    this.eventsGateway?.emitToCustomer(customer.customerId.toString(), 'RENTAL_PAID', eventPayload);

    return {
      ...rentalDto,
      paymentStatus: 'PAID',
      qrCode: null,
      checkoutUrl: null,
    };
  }

  async handoverAndActivateStoreRental(
    storeIdStr: string,
    rentalIdStr: string,
    buttonIdsRaw: Array<string | number>,
    user: any,
  ) {
    let storeId: bigint;
    let rentalId: bigint;
    let buttonIds: bigint[];
    try {
      storeId = BigInt(storeIdStr);
      rentalId = BigInt(rentalIdStr);
      buttonIds = (buttonIdsRaw || []).map((id) => BigInt(id));
    } catch {
      throw new BadRequestException('Mã cửa hàng, hợp đồng hoặc nút bấm không hợp lệ');
    }
    if (!user?.userId) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ');
    }
    const actorUserId = BigInt(user.userId);

    const updated = await this.rentalsRepo.handoverAndActivateStoreRentalTx(
      storeId,
      rentalId,
      buttonIds,
      actorUserId,
    );

    await this.invalidateRentalCaches(updated?.customer?.userId, storeId);

    const occurredAt = new Date().toISOString();
    const eventId = `rental-activated-${rentalId.toString()}`;
    const payload = {
      eventId,
      rentalId: rentalId.toString(),
      rentalCode: updated?.rentalCode || '',
      storeId: storeIdStr,
      status: 'ACTIVE',
      occurredAt,
    };
    this.eventsGateway?.emitToStore(storeIdStr, 'RENTAL_ACTIVATED', payload);
    this.eventsGateway?.emitToStore(storeIdStr, 'RENTAL_HANDOVER_COMPLETED', payload);
    if (updated?.customerId) {
      this.eventsGateway?.emitToCustomer(updated.customerId.toString(), 'RENTAL_ACTIVATED', payload);
      this.eventsGateway?.emitToCustomer(updated.customerId.toString(), 'RENTAL_HANDOVER_COMPLETED', payload);
    }
    if (updated?.customer?.userId && this.notificationsService) {
      await this.notificationsService
        .dispatchRentalEventNotification({
          eventType: 'RENTAL_HANDOVER_COMPLETED',
          userId: updated.customer.userId,
          rentalCode: updated.rentalCode,
          eventId,
          channel: 'IN_APP',
        })
        .catch(() => { });
    }

    return RentalResponseDto.fromEntity(updated);
  }

  async lookupStoreCustomer(storeIdStr: string, query: string, user: any) {
    let storeId: bigint;
    try {
      storeId = BigInt(storeIdStr);
    } catch {
      throw new BadRequestException('Mã cửa hàng không hợp lệ');
    }
    if (!user?.userId) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ');
    }
    const actorRole = user?.role || user?.roleCode;
    await this.rentalsRepo.verifyStoreRentalActorAccess(storeId, BigInt(user.userId), {
      allowSystemStaffRead: true,
      actorRole,
    });

    const trimmed = String(query || '').trim();
    if (!trimmed) {
      throw new BadRequestException('Vui lòng nhập số điện thoại hoặc email khách hàng cần tra cứu');
    }
    const isEmail = trimmed.includes('@');
    const resolved = await this.rentalsRepo.resolveStoreRentalAccount({
      storeId,
      customerPhone: isEmail ? undefined : trimmed,
      customerEmail: isEmail ? trimmed : undefined,
    });

    return {
      customerId: resolved.customerProfile ? resolved.customerProfile.customerId.toString() : null,
      userId: resolved.user.userId.toString(),
      fullName: resolved.user?.fullName || null,
      phone: resolved.customerProfile?.phone || resolved.user?.phone || null,
      email: resolved.user?.email || null,
      status: resolved.user?.status || 'ACTIVE',
      defaultAddress: resolved.defaultAddress ?? null,
    };
  }

  async searchStoreRentalCustomers(
    storeIdStr: string,
    query: { search?: string; page?: number; pageSize?: number },
    user: any,
  ) {
    let storeId: bigint;
    try {
      storeId = BigInt(storeIdStr);
    } catch {
      throw new BadRequestException('Mã cửa hàng không hợp lệ');
    }
    if (!user?.userId) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ');
    }
    const actorRole = user?.role || user?.roleCode;
    await this.rentalsRepo.verifyStoreRentalActorAccess(storeId, BigInt(user.userId), {
      allowSystemStaffRead: true,
      actorRole,
    });

    const result = await this.rentalsRepo.searchActiveCustomerProfiles({
      search: query?.search,
      page: query?.page,
      pageSize: query?.pageSize,
      storeId,
    });

    const items = result.items.map((c: any) => ({
      customerId: c.customerId != null ? c.customerId.toString() : null,
      userId: c.userId != null ? c.userId.toString() : c.user?.userId?.toString() ?? null,
      storeId: storeId.toString(),
      fullName: c.user?.fullName || null,
      phone: c.phone || c.user?.phone || null,
      email: c.user?.email || null,
      status: c.user?.status || 'ACTIVE',
      defaultAddress: c.defaultAddress ?? null,
    }));

    return {
      items,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
    };
  }

  async refundStoreDeposit(
    storeIdStr: string,
    rentalIdStr: string,
    note: string | undefined,
    user: any,
  ) {
    let storeId: bigint;
    let rentalId: bigint;
    try {
      storeId = BigInt(storeIdStr);
      rentalId = BigInt(rentalIdStr);
    } catch {
      throw new BadRequestException('Mã cửa hàng hoặc hợp đồng thuê không hợp lệ');
    }
    if (!user?.userId) {
      throw new ForbiddenException('Tài khoản nhân viên không hợp lệ');
    }

    const result = await this.rentalsRepo.refundStoreDepositTx(
      storeId,
      rentalId,
      BigInt(user.userId),
      note,
    );

    await this.invalidateRentalCaches(undefined, storeId);

    if (!result.alreadyProcessed) {
      const occurredAt = new Date().toISOString();
      const payload = {
        eventId: `store-rental-refunded-${rentalId.toString()}-${result.refundId}`,
        rentalId: result.rentalId,
        rentalCode: result.rentalCode,
        refundId: result.refundId,
        storeId: storeIdStr,
        status: result.status,
        refundStatus: result.refundStatus,
        paymentStatus: result.paymentStatus,
        amount: result.amount,
        occurredAt,
      };
      const wsEventName = result.status === 'REFUNDED' ? 'RENTAL_REFUNDED' : 'RENTAL_REFUND_PENDING';
      this.eventsGateway?.emitToStore(storeIdStr, wsEventName, payload);
      if (result.customerId) {
        this.eventsGateway?.emitToCustomer(result.customerId, wsEventName, payload);
      }
    }

    return result;
  }
}
