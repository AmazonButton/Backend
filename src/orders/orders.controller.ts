import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  Request,
  NotFoundException,
  Inject,
  HttpCode,
} from '@nestjs/common';
import { OrdersService } from './orders.service';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { DeliverOrderDto } from './dto/deliver-order.dto';
import { DeliveryFailureDto } from './dto/delivery-failure.dto';
import { DriverOrdersQueryDto } from './dto/driver-orders-query.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { SimulateButtonPressDto } from './dto/simulate-button-press.dto';
import { RefundOrderDto } from './dto/refund-order.dto';
import { DeliveryQuoteDto } from './dto/delivery-quote.dto';
import { BatchDeliveryEligibilityDto } from './dto/batch-delivery-eligibility.dto';
import { QuickReorderDto } from './dto/quick-reorder.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('orders')
export class OrdersController {
  constructor(@Inject(OrdersService) private readonly ordersService: OrdersService) { }

  @Get()
  async list(@Request() req: any, @Query() query: OrderQueryDto) {
    const result = await this.ordersService.list(req.user, query);
    return {
      success: true,
      message: 'Lấy danh sách đơn hàng thành công',
      data: result.orders,
      pagination: result.pagination,
    };
  }

  @Roles('STORE_OWNER', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get('delivery-queue')
  async getDeliveryQueue(
    @Request() req: any,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
  ) {
    const safePage = Math.max(1, Number(page) || 1);
    const safePageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
    const result = await this.ordersService.getDeliveryQueue(
      req.user,
      safePage,
      safePageSize,
    );
    return {
      success: true,
      message: 'Lấy danh sách hàng đợi giao hàng thành công',
      data: result.orders,
      pagination: result.pagination,
    };
  }

  @Roles('STORE_OWNER', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get('driver/my-orders')
  async getDriverOrders(@Request() req: any, @Query() query: DriverOrdersQueryDto) {
    const data = await this.ordersService.getDriverOrders(req.user, query);
    const page = data.pagination?.page || query.page || 1;
    const pageSize = query.pageSize || query.limit || data.pagination?.limit || 20;
    const totalItems = data.pagination?.total || 0;
    const totalPages = Math.ceil(totalItems / pageSize);

    return {
      success: true,
      message: 'Lấy danh sách đơn hàng tài xế thành công',
      data: data.orders,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
      summary: data.summary,
    };
  }

  @Get(':id/timeline')
  async getTimeline(@Param('id') id: string, @Request() req: any) {
    const data = await this.ordersService.getTimeline(id, req.user);
    return {
      success: true,
      message: 'Lấy dòng thời gian đơn hàng thành công',
      data,
    };
  }

  @Get(':id')
  async getById(@Param('id') id: string, @Request() req: any) {
    const data = await this.ordersService.getById(id, req.user);
    if (!data) throw new NotFoundException('Đơn hàng không tồn tại');
    return { success: true, data };
  }

  @Roles('CUSTOMER')
  @HttpCode(200)
  @Post('delivery-quote')
  async getDeliveryQuote(@Body() body: DeliveryQuoteDto, @Request() req: any) {
    const data = await this.ordersService.getDeliveryQuote(body, req.user);
    return {
      success: true,
      message: data.eligible
        ? 'Địa chỉ nằm trong phạm vi giao hàng miễn phí'
        : 'Địa chỉ nằm ngoài phạm vi giao hàng 5 km',
      data,
    };
  }

  @Roles('CUSTOMER')
  @Post('quick-reorder')
  async quickReorder(@Request() req: any, @Body() body: QuickReorderDto) {
    const idempotencyKey =
      (req.headers?.['x-idempotency-key'] as string) ||
      (req.headers?.['idempotency-key'] as string) ||
      (body as any)?.idempotencyKey;
    const data = await this.ordersService.quickReorder(body, req.user, idempotencyKey);
    return { success: true, message: 'Đặt hàng thành công!', data };
  }

  @Post('simulate-button-press')
  async simulateButtonPress(@Request() req: any, @Body() body: SimulateButtonPressDto) {
    return this.ordersService.simulateButtonPress(body, req.user);
  }

  @Roles('STORE_OWNER', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post(':id/claim')
  async claimOrder(@Param('id') id: string, @Request() req: any) {
    const data = await this.ordersService.claimOrder(id, req.user);
    return { success: true, message: 'Nhận đơn hàng thành công!', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post(':id/takeover-delivery')
  async takeoverDelivery(@Param('id') id: string, @Request() req: any) {
    const data = await this.ordersService.takeoverLegacyDelivery(id, req.user);
    return { success: true, message: 'Chủ cửa hàng đã tiếp nhận lại đơn đang giao thành công!', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post(':id/deliver')
  async deliverOrder(@Param('id') id: string, @Body() body: DeliverOrderDto, @Request() req: any) {
    const data = await this.ordersService.completeDelivery(id, body, req.user);
    return { success: true, message: 'Hoàn tất giao hàng thành công!', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post(':id/fail')
  async failDelivery(@Param('id') id: string, @Body() body: DeliveryFailureDto, @Request() req: any) {
    const data = await this.ordersService.failDelivery(id, body, req.user);
    return { success: true, message: 'Đã ghi nhận giao hàng thất bại', data };
  }

  @Roles('CUSTOMER', 'STORE_OWNER', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get(':id/pod-view')
  async getPodView(@Param('id') id: string, @Request() req: any) {
    const data = await this.ordersService.getPodViewUrl(id, req.user);
    return { success: true, message: 'Lấy link xem ảnh xác thực giao hàng thành công', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Patch(':id/status')
  async updateStatus(@Param('id') id: string, @Body() body: UpdateOrderStatusDto, @Request() req: any) {
    const data = await this.ordersService.updateOrderStatus(id, body.status, req.user, body.reason);
    return { success: true, message: `Đã cập nhật trạng thái đơn: ${body.status}`, data };
  }

  @HttpCode(200)
  @Post(':id/cancel')
  async cancel(@Param('id') id: string, @Request() req: any, @Body('reason') reason?: string) {
    const data = await this.ordersService.cancelOrder(id, reason || 'Khách hàng hủy đơn', req.user);
    return { success: true, message: 'Đã hủy đơn hàng thành công', data };
  }

  @HttpCode(200)
  @Post('delivery-eligibility/batch')
  async checkBatchDeliveryEligibility(@Request() req: any, @Body() body: BatchDeliveryEligibilityDto) {
    const data = await this.ordersService.checkBatchDeliveryEligibility(req.user, body);
    return { success: true, message: 'Kiểm tra khoảng cách giao hàng thành công', data };
  }

  @Roles('SUPER_ADMIN')
  @HttpCode(200)
  @Post(':id/refund')
  async refund(@Param('id') id: string, @Request() req: any, @Body() body: RefundOrderDto) {
    const data = await this.ordersService.refundOrder(id, body, req.user);
    return {
      success: true,
      message:
        data?.paymentStatus === 'REFUNDED'
          ? 'Đã hoàn tất hoàn tiền đơn hàng'
          : 'Đã gửi yêu cầu chi hoàn tiền PayOS, đang chờ xác nhận đối soát',
      data,
    };
  }
}
