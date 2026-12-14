import { Injectable, Inject, Optional, NotFoundException, BadRequestException, ForbiddenException, UnauthorizedException, InternalServerErrorException } from '@nestjs/common';
import { BillingChargesRepository, CreateChargeInput } from './billing-charges.repository';
import { Prisma } from '@prisma/client';
import { calculateRentalPricing } from '../rentals/rental-pricing';
import { DashboardCacheService } from '../common/cache/dashboard-cache.service';
import { invalidateRentalMutationCaches } from '../rentals/rental-cache-invalidation';
import { EventsGateway } from '../websocket/events.gateway';

@Injectable()
export class BillingChargesService {
  constructor(
    @Inject(BillingChargesRepository) private readonly repository: BillingChargesRepository,
    @Optional() @Inject(DashboardCacheService) private readonly cacheService?: DashboardCacheService,
    @Optional() @Inject(EventsGateway) private readonly eventsGateway?: EventsGateway,
  ) {}

  async createInitialRentalCharge(params: {
    rentalId: bigint;
    customerId: bigint;
    rentAmount: number;
    depositAmount: number;
    months?: number;
    buttonQuantity?: number;
    paymentMethod?: string;
  }) {
    const quantity = params.buttonQuantity ?? 1;
    const months = params.months ?? 1;
    const totalRent = new Prisma.Decimal(params.rentAmount ?? 30000 * quantity * months);
    const pricing = calculateRentalPricing({
      buttonQuantity: quantity, months,
      monthlyPackagePrice: totalRent.div(months),
      packageDepositFee: params.depositAmount ?? 200000 * quantity,
    });
    return this.repository.createChargeWithLines({
      rentalId: params.rentalId, customerId: params.customerId, purpose: 'RENTAL_INITIAL',
      targetType: 'RENTAL', targetId: params.rentalId, totalAmount: pricing.totalAmount.toNumber(),
      paymentMethod: params.paymentMethod || 'PAYOS',
      lines: [
        {
          lineType: pricing.lines.rent.lineType,
          amount: pricing.lines.rent.amount.toNumber(),
          description: pricing.lines.rent.description,
          quantity: pricing.lines.rent.quantity,
          unitPrice: pricing.lines.rent.unitPrice.toNumber(),
          durationUnit: pricing.lines.rent.durationUnit,
          durationCount: pricing.lines.rent.durationCount,
        },
        {
          lineType: pricing.lines.deposit.lineType,
          amount: pricing.lines.deposit.amount.toNumber(),
          description: pricing.lines.deposit.description,
          quantity: pricing.lines.deposit.quantity,
          unitPrice: pricing.lines.deposit.unitPrice.toNumber(),
          durationUnit: undefined,
          durationCount: undefined,
        },
      ],
    });
  }


  async createStoreSubscriptionCharge(params: {
    storeId: bigint;
    planId?: bigint;
    planCode?: string;
    planName?: string;
    amount?: number;
    durationDays?: number;
    maxProducts?: number;
    paymentMethod?: string;
    planSnapshot?: Record<string, any>;
  }) {
    const amount = params.amount || 60000;
    const durationDays = params.durationDays || 30;
    const planName = params.planName || 'Gói duy trì gian hàng';

    const snapshot = params.planSnapshot || (params.planId ? {
      planId: params.planId.toString(),
      planCode: params.planCode,
      planName: params.planName,
      price: amount,
      durationDays: durationDays,
      maxProducts: params.maxProducts,
      snapshotAt: new Date().toISOString(),
    } : null);

    const chargeInput: CreateChargeInput = {
      storeId: params.storeId,
      payerStoreId: params.storeId,
      planId: params.planId,
      planSnapshot: snapshot,
      purpose: 'STORE_SUBSCRIPTION',
      targetType: 'STORE',
      targetId: params.storeId,
      totalAmount: amount,
      lines: [
        {
          lineType: 'STORE_SUBSCRIPTION',
          amount,
          description: `Phí duy trì gian hàng - ${planName} (${durationDays} ngày)`,
          durationUnit: 'DAY',
          durationCount: durationDays,
          quantity: 1,
          unitPrice: amount,
        },
      ],
      paymentMethod: params.paymentMethod || 'PAYOS',
    };

    return this.repository.createChargeWithLines(chargeInput);
  }

  async createStoreWalletTopupCharge(params: {
    storeId: bigint;
    amount: number;
  }) {
    const cleanAmount = Math.trunc(Number(params.amount));
    if (!Number.isSafeInteger(cleanAmount) || cleanAmount < 10000 || cleanAmount > 50000000) {
      throw new BadRequestException('Số tiền nạp ví phải là số nguyên từ 10.000đ đến 50.000.000đ');
    }

    const chargeInput: CreateChargeInput = {
      storeId: params.storeId,
      payerStoreId: params.storeId,
      purpose: 'STORE_WALLET_TOPUP',
      targetType: 'STORE',
      targetId: params.storeId,
      totalAmount: cleanAmount,
      lines: [
        {
          lineType: 'STORE_WALLET_TOPUP',
          amount: cleanAmount,
          description: `Nạp tiền vào ví cửa hàng (${cleanAmount.toLocaleString('vi-VN')}đ)`,
          quantity: 1,
          unitPrice: cleanAmount,
        },
      ],
      paymentMethod: 'PAYOS',
    };

    return this.repository.createChargeWithLines(chargeInput);
  }

  async settleCharge(chargeId: bigint, receipt: any, actor?: any) {
    if (typeof receipt === 'string') {
      throw new BadRequestException('Chỉ chấp nhận biên lai thanh toán đã được xác minh từ cổng thanh toán (verified: true)');
    }

    if (!receipt || typeof receipt !== 'object' || receipt.verified !== true) {
      throw new BadRequestException('Chỉ chấp nhận biên lai thanh toán đã được xác minh từ cổng thanh toán (verified: true)');
    }

    const charge = await this.repository.findChargeById(chargeId);
    if (!charge) {
      throw new NotFoundException(`Khoản thu #${chargeId} không tồn tại`);
    }

    const receiptLedgerEnabled = ['RENTAL_INITIAL', 'RENTAL_EXTENSION', 'STORE_SUBSCRIPTION'].includes(charge.purpose);
    if (charge.status === 'PAID' && !receiptLedgerEnabled) {
      return {
        alreadySettled: true,
        status: 'PAID',
        charge,
        storeWalletCredited: false,
      };
    }

    return this.settleAndInvalidate(chargeId, receipt, actor, charge);
  }

  async reconcileAndSettleCharge(chargeId: bigint, providerTransactionCode: string, actor: any) {
    if (!providerTransactionCode || typeof providerTransactionCode !== 'string' || providerTransactionCode.trim().length === 0) {
      throw new BadRequestException('Mã giao dịch đối soát của cổng thanh toán (providerTransactionCode) là bắt buộc');
    }

    const charge = await this.repository.findChargeById(chargeId);
    if (!charge) {
      throw new NotFoundException(`Khoản thu #${chargeId} không tồn tại`);
    }

    const receiptLedgerEnabled = ['RENTAL_INITIAL', 'RENTAL_EXTENSION', 'STORE_SUBSCRIPTION'].includes(charge.purpose);
    if (charge.status === 'PAID' && !receiptLedgerEnabled) {
      return {
        alreadySettled: true,
        status: 'PAID',
        charge,
        storeWalletCredited: false,
      };
    }

    // Verify against provider or sandbox/mock
    const clientId = process.env.PAYOS_CLIENT_ID?.trim();
    const isMock = process.env.PAYOS_MOCK_PAYMENT === 'true' || clientId === 'mock_client_id' || clientId?.startsWith('ci_test_');
    const isAllowedMockEnv = ['test', 'development', 'local'].includes(process.env.NODE_ENV || '');

    if (isMock && !isAllowedMockEnv) {
      throw new BadRequestException('Chế độ giả lập thanh toán (Mock payment) bị cấm tuyệt đối trên môi trường Staging và Production');
    }

    let actualProviderTxCode = providerTransactionCode.trim();
    let paidAmount = Number(charge.totalAmount);
    let paidAt = new Date();

    if (!isMock) {
      // In production: server-to-server query to verify transaction
      const apiKey = process.env.PAYOS_API_KEY?.trim();
      if (!clientId || !apiKey) {
        throw new BadRequestException('Cổng thanh toán PayOS chưa được cấu hình đầy đủ để đối soát server-to-server');
      }
      try {
        const orderCodeOrId = charge.paymentLinkId || charge.chargeCode;
        const response = await fetch(`https://api-merchant.payos.vn/v2/payment-requests/${orderCodeOrId}`, {
          method: 'GET',
          headers: {
            'x-client-id': clientId,
            'x-api-key': apiKey,
          },
        });
        const result = await response.json();
        if (result.code !== '00' || result.data?.status !== 'PAID') {
          throw new BadRequestException(`Giao dịch trên PayOS chưa hoàn tất thanh toán (trạng thái: ${result.data?.status || result.desc})`);
        }

        const trimmedCode = providerTransactionCode.trim();
        const txs = Array.isArray(result.data.transactions) ? result.data.transactions : [];
        const matchedTx = txs.find((item: any) => String(item?.reference || '').trim() === trimmedCode);

        if (receiptLedgerEnabled) {
          if (!matchedTx || (result.data.paymentLinkId || result.data.id) !== charge.paymentLinkId) {
            throw new BadRequestException('Verified transaction reference and payment link binding are required');
          }
        } else if (txs.length > 0 && !matchedTx) {
          throw new BadRequestException(
            `Mã giao dịch cung cấp (${trimmedCode}) không khớp với danh sách giao dịch thực tế từ PayOS`,
          );
        }

        const providerTx = matchedTx ?? (txs.length === 0 ? undefined : txs[0]);
        const reportedTxCode = (
          providerTx?.reference ||
          (txs.length === 0 ? result.data.id?.toString() || result.data.orderCode?.toString() : '') ||
          ''
        ).trim();
        if (!reportedTxCode || (trimmedCode !== reportedTxCode && String(result.data.orderCode || '') !== trimmedCode)) {
          throw new BadRequestException(
            `Mã giao dịch cung cấp (${trimmedCode}) không khớp với mã giao dịch thực tế từ PayOS (${reportedTxCode || 'N/A'})`
          );
        }
        actualProviderTxCode = reportedTxCode;

        const reportedAmount = Number(providerTx?.amount ?? result.data.amount);
        if (!Number.isFinite(reportedAmount) || reportedAmount <= 0) {
          throw new BadRequestException('Số tiền thanh toán từ cổng thanh toán không hợp lệ');
        }
        if (reportedAmount !== Number(charge.totalAmount) && !receiptLedgerEnabled) {
          throw new BadRequestException(`Số tiền thanh toán trên PayOS (${reportedAmount}) không khớp với khoản thu (${charge.totalAmount})`);
        }
        paidAmount = reportedAmount;

        if (providerTx?.transactionDateTime) {
          paidAt = new Date(providerTx.transactionDateTime);
        }
      } catch (err: any) {
        if (err instanceof BadRequestException) throw err;
        throw new BadRequestException(`Không thể đối soát giao dịch từ PayOS: ${err.message}`);
      }
    }

    const verifiedReceipt: any = {
      provider: 'PAYOS',
      providerTransactionCode: actualProviderTxCode,
      amount: paidAmount,
      currency: charge.currency || 'VND',
      paidAt,
      verified: true,
      paymentLinkId: charge.paymentLinkId,
      metadata: { reconciledBy: actor?.userId?.toString() || 'SYSTEM' },
    };

    return this.settleAndInvalidate(chargeId, verifiedReceipt, actor, charge);
  }

  private async settleAndInvalidate(chargeId: bigint, receipt: any, actor: any, charge: any) {
    const result = await this.repository.settleChargeAtomicTx(chargeId, receipt, actor);
    if (charge.targetType === 'RENTAL') {
      try {
        const rental = await this.repository.findRentalWithCustomer(charge.targetId);
        if (this.cacheService) {
          await invalidateRentalMutationCaches(this.cacheService, rental?.customer?.userId, [rental?.fulfillmentStoreId]);
        }
        const settlementAny = result as any;
        const occurredAt = new Date().toISOString();
        const eventId = `charge-${charge.chargeId.toString()}-${occurredAt}`;
        const statusNow = settlementAny?.updatedStatus || rental.status;
        if (rental?.customerId) {
          const eventName =
            charge.purpose === 'RENTAL_EXTENSION' ? 'RENTAL_EXTENDED' : 'RENTAL_PAYMENT_CONFIRMED';
          this.eventsGateway?.emitToCustomer(rental.customerId.toString(), eventName, {
            eventId,
            rentalId: rental.rentalId?.toString(),
            rentalCode: rental.rentalCode,
            storeId: rental.fulfillmentStoreId ? rental.fulfillmentStoreId.toString() : null,
            paymentMethod: (rental as any).paymentMethod || charge.paymentMethod || 'PAYOS',
            purpose: charge.purpose,
            status: statusNow,
            paidThrough: settlementAny?.updatedPaidThrough ?? rental.paidThrough ?? null,
            totalAmount: Number(charge.totalAmount || 0),
            amount: Number(charge.totalAmount || 0),
            occurredAt,
          });
        }
          if (rental?.fulfillmentStoreId) {
            this.eventsGateway?.emitToStore(rental.fulfillmentStoreId.toString(), 'RENTAL_PAYMENT_CONFIRMED', {
              eventId,
              rentalId: rental.rentalId?.toString(),
              rentalCode: rental.rentalCode,
              storeId: rental.fulfillmentStoreId.toString(),
              paymentMethod: (rental as any).paymentMethod || charge.paymentMethod || 'PAYOS',
              purpose: charge.purpose,
              status: statusNow,
              totalAmount: Number(charge.totalAmount || 0),
              occurredAt,
            });
          }
          this.eventsGateway?.emitToAdmin?.('RENTAL_PAYMENT_CONFIRMED', {
            eventId,
            rentalId: rental?.rentalId?.toString(),
            rentalCode: rental?.rentalCode,
            purpose: charge.purpose,
            status: statusNow,
            totalAmount: Number(charge.totalAmount || 0),
          });
      } catch { /* Financial transaction already committed; never report a failed payment due to cache/socket. */ }
    } else if (charge.purpose === 'STORE_WALLET_TOPUP' && charge.targetId) {
      if (this.cacheService) {
        try {
          await Promise.all([
            this.cacheService.invalidatePrefix(`dash:store:${charge.targetId.toString()}:`),
            this.cacheService.invalidatePrefix('admin:dashboard:'),
            this.cacheService.invalidatePrefix('admin:operations'),
          ]);
        } catch { /* Financial transaction already committed. */ }
      }
      const topupPayload = {
        storeId: charge.targetId.toString(),
        reason: 'WALLET_TOPUP',
        chargeId: chargeId.toString(),
        amount: Number(charge.totalAmount || 0),
      };
      this.eventsGateway?.emitToStore(charge.targetId.toString(), 'WALLET_UPDATED', topupPayload);
      this.eventsGateway?.emitToAdmin?.('WALLET_UPDATED', topupPayload);
    } else if (charge.purpose === 'STORE_SUBSCRIPTION' && charge.targetId) {
      if (this.cacheService) {
        try {
          await Promise.all([
            this.cacheService.invalidatePrefix(`dash:store:${charge.targetId.toString()}:`),
            this.cacheService.invalidatePrefix('admin:store-subscriptions:overview:'),
            this.cacheService.invalidatePrefix('admin:dashboard:'),
          ]);
        } catch { /* Financial transaction already committed. */ }
      }
      const subPayload = {
        storeId: charge.targetId.toString(),
        chargeId: chargeId.toString(),
        status: 'ACTIVE',
        amount: Number(charge.totalAmount || 0),
      };
      this.eventsGateway?.emitToStore?.(charge.targetId.toString(), 'STORE_SUBSCRIPTION_UPDATED', subPayload);
      this.eventsGateway?.emitToAdmin?.('STORE_SUBSCRIPTION_UPDATED', subPayload);
    }
    return result;
  }

  async getChargeById(chargeId: bigint, user: any) {
    if (!user) {
      throw new UnauthorizedException('Yêu cầu xác thực tài khoản để truy cập khoản thu');
    }

    const charge = await this.repository.findChargeById(chargeId);
    if (!charge) {
      throw new NotFoundException(`Khoản thu #${chargeId} không tồn tại`);
    }

    const role = user.role || user.roleCode;
    const isAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN'].includes(role);
    if (!isAdmin) {
      const isStorePayer = charge.payerStoreId != null || charge.lines?.some((l: any) => l.lineType === 'STORE_RENT');
      const isStoreSubscription = charge.targetType === 'STORE' || charge.targetType === 'STORE_SUBSCRIPTION' || charge.purpose === 'STORE_SUBSCRIPTION';

      if (isStorePayer || isStoreSubscription) {
        const isStoreFinanceManager = ['STORE_OWNER', 'STORE_MANAGER'].includes(role);
        if (!isStoreFinanceManager) {
          throw new ForbiddenException('Chỉ chủ cửa hàng hoặc quản lý mới có quyền truy cập hóa đơn tài chính của Cửa hàng');
        }
        const userStoreId = user.storeId ? BigInt(user.storeId) : null;
        if (!userStoreId) {
          throw new ForbiddenException('Tài khoản không được liên kết với Cửa hàng');
        }
        const activeStore = await this.repository.findActiveStoreById(userStoreId);
        if (!activeStore) {
          throw new ForbiddenException('Cửa hàng không tồn tại hoặc chưa được kích hoạt');
        }
        if (!charge.payerStoreId && !isStoreSubscription) {
          throw new ForbiddenException('Khoản thu thiếu thông tin Cửa hàng chi trả');
        }
        if (charge.payerStoreId && BigInt(charge.payerStoreId) !== userStoreId) {
          throw new ForbiddenException('Bạn không có quyền truy cập vào khoản thu của Cửa hàng khác');
        }
        if (isStoreSubscription && charge.targetId && BigInt(charge.targetId) !== userStoreId) {
          throw new ForbiddenException('Bạn không có quyền truy cập vào khoản thu của Cửa hàng khác');
        }
        if (charge.targetType === 'RENTAL') {
          const rental = await this.repository.findRentalWithCustomer(charge.targetId);
          if (!rental) {
            throw new NotFoundException(`Hợp đồng thuê #${charge.targetId} không tồn tại`);
          }
          if (!rental.fulfillmentStoreId) {
            throw new ForbiddenException('Hợp đồng thuê thiếu thông tin Cửa hàng phụ trách');
          }
          if (BigInt(rental.fulfillmentStoreId) !== userStoreId) {
            throw new ForbiddenException('Hợp đồng thuê không thuộc quyền phụ trách của Cửa hàng');
          }
        }
      } else if (charge.targetType === 'RENTAL') {
        const rental = await this.repository.findRentalWithCustomer(charge.targetId);
        const customerProfileId = user.customerProfileId?.toString();
        const userId = (user.userId || user.id || user.sub)?.toString();

        const isMatch =
          rental &&
          (rental.customerId?.toString() === customerProfileId ||
            rental.customer?.userId?.toString() === userId);

        if (!isMatch) {
          throw new ForbiddenException('Bạn không có quyền truy cập vào khoản thu này');
        }
      } else {
        throw new ForbiddenException('Bạn không có quyền truy cập vào khoản thu này');
      }
    }

    return charge;
  }

  async findChargeByOrderCode(orderCode: string, paymentLinkId?: string) {
    return this.repository.findChargeByOrderCode(orderCode, paymentLinkId);
  }

  async createPayosPaymentRequestForCharge(
    chargeId: bigint,
    user: any,
    customReturnUrl?: string,
    customCancelUrl?: string,
  ) {
    const charge = await this.getChargeById(chargeId, user);
    if (!charge) {
      throw new NotFoundException(`Khoản thu #${chargeId} không tồn tại`);
    }

    if (charge.status === 'PAID') {
      throw new BadRequestException('Khoản thu đã được thanh toán hoàn tất');
    }
    if (charge.status !== 'PENDING') {
      throw new BadRequestException(`Không thể tạo liên kết thanh toán cho khoản thu ở trạng thái ${charge.status}`);
    }

    // Idempotent return: if charge is already PENDING and has active payment link, return it
    if (charge.paymentLinkId && charge.checkoutUrl && charge.providerTransactionCode) {
      return {
        paymentTransactionId: charge.chargeId.toString(),
        chargeCode: charge.chargeCode,
        orderCode: Number(charge.providerTransactionCode),
        amount: Number(charge.totalAmount),
        checkoutUrl: charge.checkoutUrl,
        qrCode: charge.qrCode,
        paymentLinkId: charge.paymentLinkId,
        currency: 'VND',
        status: 'PENDING',
      };
    }

    const orderAmount = Number(charge.totalAmount);
    if (!orderAmount || orderAmount < 1000) {
      throw new BadRequestException('Số tiền thanh toán phải từ 1.000 VND trở lên');
    }

    // NV-05: Ensure deterministic and stable orderCode per billing charge to prevent concurrent requests
    // from generating different orderCodes that overwrite providerTransactionCode and orphan callbacks.
    let orderCode: number;
    if (charge.providerTransactionCode) {
      orderCode = Number(charge.providerTransactionCode);
    } else {
      orderCode = Math.floor(Date.now() / 1000) * 1000 + Math.floor(Math.random() * 1000);
      if (typeof this.repository.assignStableOrderCode === 'function') {
        const refreshed = await this.repository.assignStableOrderCode(charge.chargeId, orderCode.toString());
        if (refreshed?.paymentLinkId && refreshed?.checkoutUrl) {
          return {
            paymentTransactionId: charge.chargeId.toString(),
            chargeCode: refreshed.chargeCode,
            orderCode: Number(refreshed.providerTransactionCode),
            amount: Number(refreshed.totalAmount),
            checkoutUrl: refreshed.checkoutUrl,
            qrCode: refreshed.qrCode,
            paymentLinkId: refreshed.paymentLinkId,
            currency: 'VND',
            status: 'PENDING',
          };
        }
        if (refreshed?.providerTransactionCode) {
          orderCode = Number(refreshed.providerTransactionCode);
        }
      }
    }
    const description = (charge.chargeCode || `CHG${charge.chargeId}`).slice(0, 25);
    const returnUrl = customReturnUrl || process.env.PAYOS_RETURN_URL || 'http://localhost:3000/payment/success';
    const cancelUrl = customCancelUrl || process.env.PAYOS_CANCEL_URL || 'http://localhost:3000/payment/cancel';

    const clientId = process.env.PAYOS_CLIENT_ID?.trim();
    const apiKey = process.env.PAYOS_API_KEY?.trim();
    const isMock = process.env.PAYOS_MOCK_PAYMENT === 'true' || clientId === 'mock_client_id' || clientId?.startsWith('ci_test_') || !clientId;
    const isAllowedMockEnv = ['test', 'development', 'local'].includes(process.env.NODE_ENV || '');

    if (isMock && !isAllowedMockEnv) {
      throw new BadRequestException('Chế độ giả lập thanh toán (Mock payment) bị cấm tuyệt đối trên môi trường Staging và Production');
    }

    const checksumKey = process.env.PAYOS_CHECKSUM_KEY?.trim() || (isAllowedMockEnv ? 'mock_checksum_key_dev' : '');
    if (!isMock && !checksumKey) {
      throw new InternalServerErrorException('Chưa cấu hình khóa PAYOS_CHECKSUM_KEY trong hệ thống');
    }

    if (isMock) {
      const mockPaymentLinkId = `pl_${orderCode}`;
      const mockCheckoutUrl = `https://pay.payos.vn/web/${mockPaymentLinkId}`;
      const mockQrCode = `vietqr://pay?bin=970422&acc=1029384756&amount=${orderAmount}&desc=${orderCode}`;

      await this.repository.updatePaymentLinkDetails(charge.chargeId, {
        paymentLinkId: mockPaymentLinkId,
        checkoutUrl: mockCheckoutUrl,
        qrCode: mockQrCode,
        providerTransactionCode: orderCode.toString(),
      });

      return {
        paymentTransactionId: charge.chargeId.toString(),
        chargeCode: charge.chargeCode,
        orderCode,
        amount: orderAmount,
        checkoutUrl: mockCheckoutUrl,
        qrCode: mockQrCode,
        paymentLinkId: mockPaymentLinkId,
        currency: 'VND',
        status: 'PENDING',
      };
    }

    const { signPaymentRequest } = await import('../payments/payos.helper');
    const signature = signPaymentRequest(
      {
        amount: orderAmount,
        cancelUrl,
        description,
        orderCode,
        returnUrl,
      },
      checksumKey,
    );

    const response = await fetch('https://api-merchant.payos.vn/v2/payment-requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': clientId!,
        'x-api-key': apiKey!,
      },
      body: JSON.stringify({
        orderCode,
        amount: orderAmount,
        description,
        cancelUrl,
        returnUrl,
        signature,
      }),
    });

    const result = await response.json();
    if (result.code !== '00') {
      throw new BadRequestException(`PayOS trả về lỗi: ${result.desc || 'Không thể tạo liên kết thanh toán'}`);
    }

    const paymentLinkId = result.data.paymentLinkId;
    const checkoutUrl = result.data.checkoutUrl;
    const qrCode = result.data.qrCode;

    await this.repository.updatePaymentLinkDetails(charge.chargeId, {
      paymentLinkId,
      checkoutUrl,
      qrCode,
      providerTransactionCode: orderCode.toString(),
    });

    return {
      paymentTransactionId: charge.chargeId.toString(),
      chargeCode: charge.chargeCode,
      orderCode,
      amount: orderAmount,
      checkoutUrl,
      qrCode,
      paymentLinkId,
      currency: 'VND',
      status: 'PENDING',
    };
  }
}
