import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  Request,
  UseGuards,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { Idempotent } from '../common/idempotency/idempotency.decorator';
import { buildPaginatedResponse } from '../common/utils/pagination.helper';
import { PaymentRefundsService } from './payment-refunds.service';
import {
  AdminListPaymentRefundObligationsQueryDto,
  StoreInitiatePaymentRefundPayoutDto,
} from './dto/refund-obligation.dto';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('STORE_OWNER')
@Controller('store/payment-refunds')
export class StorePaymentRefundsController {
  constructor(private readonly paymentRefundsService: PaymentRefundsService) {}

  @Get('obligations')
  async listObligations(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: AdminListPaymentRefundObligationsQueryDto,
    @Request() req: any,
  ) {
    const result = await this.paymentRefundsService.listStoreOwnerObligations(query, req.user);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách nghĩa vụ hoàn tiền đơn hủy của cửa hàng thành công',
    );
  }

  @Get('obligations/:id')
  async getObligation(@Param('id') id: string, @Request() req: any) {
    const data = await this.paymentRefundsService.getStoreOwnerObligationById(id, req.user);
    return {
      success: true,
      message: 'Lấy chi tiết nghĩa vụ hoàn tiền đơn hủy thành công',
      data,
    };
  }

  @UseInterceptors(IdempotencyInterceptor)
  @Post('obligations/:id/payout')
  @Idempotent({ required: true, ttlSeconds: 86400 })
  async initiatePayout(
    @Param('id') id: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    body: StoreInitiatePaymentRefundPayoutDto,
    @Request() req: any,
  ) {
    const data = await this.paymentRefundsService.initiateStoreOwnerObligationPayout(
      id,
      body || {},
      req.user,
    );
    return {
      success: true,
      message:
        data?.status === 'REFUNDED'
          ? 'Hoàn tiền cho khách hàng qua PayOS Payout thành công'
          : 'Đã ghi nhận yêu cầu hoàn tiền và đang xử lý đối soát qua PayOS',
      data,
    };
  }

  @Post('obligations/:id/sync')
  async syncObligation(@Param('id') id: string, @Request() req: any) {
    const data = await this.paymentRefundsService.syncStoreOwnerObligationStatus(id, req.user);
    return {
      success: true,
      message: 'Đã đồng bộ trạng thái đối soát hoàn tiền PayOS',
      data,
    };
  }
}
