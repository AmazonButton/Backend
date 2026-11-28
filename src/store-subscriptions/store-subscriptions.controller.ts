import { Controller, Get, Post, Body, UseGuards, Request, ForbiddenException, BadRequestException, Query, Param, Inject, Optional, forwardRef } from '@nestjs/common';
import { StoreSubscriptionsService } from './store-subscriptions.service';
import { SubscribePlanDto } from './dto/subscription.dto';
import { RenewSubscriptionChargeDto } from './dto/renew-subscription-charge.dto';
import { StoreSubscriptionQueryDto } from './dto/store-subscription-query.dto';
import { StoreQueryDto } from '../store-wallet/dto/wallet.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { buildPaginatedResponse } from '../common/utils/pagination.helper';
import { BillingChargesService } from '../billing-charges/billing-charges.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('STORE_OWNER', 'STORE_MANAGER')
@Controller('store/subscriptions')
export class StoreSubscriptionsController {
  constructor(
    private readonly subscriptionsService: StoreSubscriptionsService,
    @Optional() @Inject(forwardRef(() => BillingChargesService)) private readonly billingChargesService?: any,
  ) { }

  private extractStoreId(req: any, query?: { storeId?: string }): bigint {
    const isSuperAdmin = ['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(req.user?.role);
    if (isSuperAdmin && query?.storeId) {
      return BigInt(query.storeId);
    }
    const storeId = req.user?.storeId || req.user?.ownedStores?.[0]?.storeId;
    if (!storeId) {
      throw new ForbiddenException('Không tìm thấy thông tin cửa hàng liên kết (storeId)');
    }
    return BigInt(storeId);
  }

  @Get()
  async getSubscriptionHistory(
    @Request() req: any,
    @Query() query?: StoreSubscriptionQueryDto,
  ) {
    const storeId = this.extractStoreId(req, query);
    const result = await this.subscriptionsService.listStoreSubscriptions(storeId, {
      page: Math.max(1, Number(query?.page) || 1),
      pageSize: Math.min(100, Math.max(1, Number(query?.pageSize) || 20)),
      status: query?.status,
    });

    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy lịch sử gói đăng ký gian hàng thành công',
    );
  }

  @Get('current')
  async getCurrent(@Request() req: any, @Query() query?: StoreQueryDto) {
    const storeId = this.extractStoreId(req, query);
    const data = await this.subscriptionsService.getCurrentSubscription(storeId);
    return { success: true, data };
  }

  @Get('plans')
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'CUSTOMER')
  async getActivePlansCatalog() {
    const data = await this.subscriptionsService.listPlans();
    return {
      success: true,
      message: 'Lấy danh sách các gói dịch vụ gian hàng thành công',
      data,
    };
  }

  @Get(':id')
  async getSubscriptionDetail(
    @Param('id') id: string,
    @Request() req: any,
    @Query() query?: StoreQueryDto,
  ) {
    const storeId = this.extractStoreId(req, query);
    const data = await this.subscriptionsService.getStoreSubscriptionById(BigInt(id), storeId);
    return {
      success: true,
      message: 'Lấy chi tiết gói đăng ký thành công',
      data,
    };
  }

  @Post('subscribe')
  async subscribe(@Request() req: any, @Body() body: SubscribePlanDto, @Query() query?: StoreQueryDto) {
    const storeId = this.extractStoreId(req, query);
    let idempotencyKey = body.idempotencyKey || req.headers?.['idempotency-key'] || req.headers?.['x-idempotency-key'];
    if (idempotencyKey) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
        throw new BadRequestException('Idempotency key không hợp lệ (tối đa 128 ký tự, chỉ gồm A-Za-z0-9._:-) ');
      }
    }
    const data = await this.subscriptionsService.subscribeWithWallet(storeId, body.planId, idempotencyKey);
    return { success: true, message: 'Đăng ký gói thuê gian hàng thành công!', data };
  }

  @Post('renew-charge')
  async createRenewCharge(
    @Request() req: any,
    @Body() body: RenewSubscriptionChargeDto,
    @Query() query?: StoreQueryDto,
  ) {
    const storeId = this.extractStoreId(req, query);
    if (!this.billingChargesService) {
      throw new BadRequestException('Dịch vụ thu tiền BillingChargesService chưa sẵn sàng');
    }

    if (!body?.planId) {
      throw new BadRequestException('Mã gói dịch vụ (planId) là bắt buộc để tạo thanh toán PayOS');
    }

    let planIdBigInt: bigint;
    try {
      planIdBigInt = BigInt(body.planId);
    } catch {
      throw new BadRequestException('Mã gói dịch vụ (planId) không hợp lệ');
    }

    const plan = await this.subscriptionsService.getPlanForCheckout(planIdBigInt, { allowFreeTrial: true });

    // Xử lý riêng cho gói dùng thử / 0đ: Không gọi PayOS vì cổng thanh toán không hỗ trợ giao dịch 0đ.
    const isTrial = Number(plan.price) === 0 || plan.planCode.toUpperCase().includes('TRIAL');
    if (isTrial && Number(plan.price) === 0) {
      const hasUsed = await this.subscriptionsService.hasUsedTrialSubscription(storeId);
      if (hasUsed) {
        throw new BadRequestException(
          'Cửa hàng đã từng sử dụng gói dùng thử 7 ngày. Mỗi tài khoản chỉ được dùng thử 1 lần duy nhất.',
        );
      }

      const sub = await this.subscriptionsService.subscribeWithWallet(storeId, plan.planId);
      return {
        success: true,
        message: `Kích hoạt thành công gói dùng thử 7 ngày miễn phí (${plan.planName})!`,
        data: {
          isTrial: true,
          subscription: sub,
        },
      };
    }

    const charge = await this.billingChargesService.createStoreSubscriptionCharge({
      storeId,
      planId: plan.planId,
      planCode: plan.planCode,
      planName: plan.planName,
      amount: Number(plan.price),
      durationDays: plan.durationDays,
      maxProducts: plan.maxProducts,
    });

    const paymentLink = await this.billingChargesService.createPayosPaymentRequestForCharge(
      charge.chargeId,
      req.user,
      body?.returnUrl,
      body?.cancelUrl,
    );

    return {
      success: true,
      message: `Tạo liên kết thanh toán gói ${plan.planName} (${Number(plan.price).toLocaleString('vi-VN')}đ / ${plan.durationDays} ngày) thành công`,
      data: paymentLink,
    };
  }
}

