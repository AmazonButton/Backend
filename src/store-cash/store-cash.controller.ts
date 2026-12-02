import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  Header,
  UseInterceptors,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { StoreCashService } from './store-cash.service';
import { RentalsService } from '../rentals/rentals.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { Idempotent } from '../common/idempotency/idempotency.decorator';
import {
  issueCashVoucherSchema,
  collectCashSchema,
  collectCashBodySchema,
  validateZod,
  validatePathId,
  IssueCashVoucherDto,
  CollectCashBodyDto,
  CollectCashDto,
} from './dto/store-cash.dto';

@ApiTags('Rentals - Cash Vouchers')
@Controller('rentals')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomerRentalsCashVoucherController {
  constructor(private readonly storeCashService: StoreCashService) {}

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Khách hàng tạo mã QR token xác nhận thanh toán tiền mặt tại cửa hàng' })
  @Roles('CUSTOMER')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  @Post(':rentalId/cash-vouchers')
  async issueCashVoucher(
    @Param('rentalId') rentalId: string,
    @Body() body: IssueCashVoucherDto,
    @Request() req: any,
  ) {
    validatePathId(rentalId, 'rentalId');
    const dto = validateZod(issueCashVoucherSchema, body);
    return this.storeCashService.issueCashVoucher(rentalId, dto, req.user);
  }
}

@ApiTags('Stores - Cash Receipts')
@Controller('stores/:storeId')
@UseGuards(JwtAuthGuard, RolesGuard)
export class StoreCashReceiptsController {
  constructor(
    private readonly storeCashService: StoreCashService,
    @Optional() @Inject(forwardRef(() => RentalsService)) private readonly rentalsService?: RentalsService,
  ) {}

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Danh sách hợp đồng thuê nút bấm gắn với cửa hàng (phân trang)' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get('rentals')
  async listStoreRentals(
    @Param('storeId') storeId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('paymentMethod') paymentMethod?: string,
    @Request() req?: any,
  ) {
    validatePathId(storeId, 'storeId');
    const result = await this.rentalsService!.listStoreRentals(storeId, req.user, {
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      status: status || undefined,
      paymentMethod: paymentMethod || undefined,
    });
    return {
      success: true,
      data: result.items,
      pagination: result.pagination,
    };
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cửa hàng xác nhận thu tiền mặt và cấn trừ ví nội bộ' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @UseInterceptors(IdempotencyInterceptor)
  @Idempotent({ required: true, ttlSeconds: 86400 })
  @Post('cash-receipts')
  async collectCashWithBody(
    @Param('storeId') storeId: string,
    @Body() body: CollectCashBodyDto,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    const { rentalId, ...collection } = validateZod(collectCashBodySchema, body);
    return this.storeCashService.collectCash(storeId, rentalId, collection, req.user);
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cửa hàng xác nhận thu tiền mặt cho hợp đồng thuê cụ thể' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @UseInterceptors(IdempotencyInterceptor)
  @Idempotent({ required: true, ttlSeconds: 86400 })
  @Post('rentals/:rentalId/confirm-cash-collection')
  async confirmCashCollection(
    @Param('storeId') storeId: string,
    @Param('rentalId') rentalId: string,
    @Body() body: CollectCashDto,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    validatePathId(rentalId, 'rentalId');
    const dto = validateZod(collectCashSchema, body);
    return this.storeCashService.collectCash(storeId, rentalId, dto, req.user);
  }


  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Kiểm tra thông tin hợp đồng và danh sách nút khả dụng tại kho cửa hàng trước khi bàn giao' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @Get('rentals/:rentalId/handover-preview')
  async getHandoverPreview(
    @Param('storeId') storeId: string,
    @Param('rentalId') rentalId: string,
    @Request() req: any,
    @Query() query: any,
  ) {
    validatePathId(storeId, 'storeId');
    validatePathId(rentalId, 'rentalId');
    return this.storeCashService.getHandoverPreview(storeId, rentalId, req.user, query);
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Lấy thông tin biên lai thu tiền mặt theo ID' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON', 'SUPER_ADMIN')
  @Get('cash-receipts/:receiptId')
  async getReceipt(
    @Param('storeId') storeId: string,
    @Param('receiptId') receiptId: string,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    validatePathId(receiptId, 'receiptId');
    return this.storeCashService.getReceipt(storeId, receiptId, req.user);
  }
}

@ApiTags('Admin - Billing Overpayments')
@Controller('admin/billing-overpayments')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminBillingOverpaymentsController {
  constructor(private readonly storeCashService: StoreCashService) {}

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Danh sách các nghĩa vụ đối soát tiền thừa (overpayment obligations)' })
  @Roles('ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get()
  async listOverpayments(
    @Query() query: any,
  ) {
    return this.storeCashService.listOverpayments(query);
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Xử lý / đóng nghĩa vụ tiền thừa (SUPER_ADMIN)' })
  @Roles('SUPER_ADMIN')
  @Post(':id/resolve')
  async resolveOverpayment(
    @Param('id') id: string,
    @Body() body: { status?: string; resolutionNote?: string },
    @Request() req: any,
  ) {
    return this.storeCashService.resolveOverpayment(id, body, req.user);
  }
}
