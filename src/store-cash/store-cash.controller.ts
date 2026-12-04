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
  HttpCode,
  HttpStatus,
  ValidationPipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { StoreCashService } from './store-cash.service';
import { RentalsService } from '../rentals/rentals.service';
import { CreateStoreRentalDto, HandoverActivateStoreRentalDto, RefundStoreDepositDto } from '../rentals/dto/store-rental.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { buildPaginatedResponse } from '../common/utils/pagination.helper';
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
  @Roles('CUSTOMER', 'STORE_OWNER')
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
  @ApiOperation({ summary: 'Cửa hàng tạo hợp đồng thuê nút & thu cọc cho khách hàng tại quầy' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @Post('rentals')
  async createStoreRental(
    @Param('storeId') storeId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    body: CreateStoreRentalDto,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    const data = await this.rentalsService!.createStoreRental(storeId, body, req.user);
    return {
      success: true,
      message:
        data.paymentStatus === 'PAID'
          ? 'Tạo hợp đồng thuê nút và thu tiền cọc tại cửa hàng thành công'
          : 'Tạo hợp đồng thuê nút thành công, vui lòng thanh toán tiền cọc qua PayOS',
      data,
    };
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cửa hàng gắn nút trong kho & kích hoạt hợp đồng đã thanh toán cọc' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @HttpCode(HttpStatus.OK)
  @Post('rentals/:rentalId/handover-activate')
  async handoverAndActivateStoreRental(
    @Param('storeId') storeId: string,
    @Param('rentalId') rentalId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    body: HandoverActivateStoreRentalDto,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    validatePathId(rentalId, 'rentalId');
    const data = await this.rentalsService!.handoverAndActivateStoreRental(
      storeId,
      rentalId,
      body.buttonIds,
      req.user,
    );
    return {
      success: true,
      message: 'Đã gắn nút và kích hoạt hợp đồng thành công',
      data,
    };
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cửa hàng tìm kiếm tài khoản khách hàng đăng ký trên hệ thống để tạo hợp đồng thuê nút' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @Get('rental-customers')
  async searchStoreRentalCustomers(
    @Param('storeId') storeId: string,
    @Query('search') search: string | undefined,
    @Query('page') page: string | undefined,
    @Query('pageSize') pageSize: string | undefined,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    const result = await this.rentalsService!.searchStoreRentalCustomers(
      storeId,
      {
        search,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 5,
      },
      req.user,
    );
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Tìm kiếm tài khoản khách hàng thành công',
    );
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Cửa hàng tra cứu tài khoản khách hàng theo SĐT hoặc Email trước khi tạo hợp đồng thuê nút' })
  @Roles('STORE_OWNER', 'STORE_MANAGER', 'STAFF_BUTTON')
  @Get('customers/lookup')
  async lookupStoreCustomer(
    @Param('storeId') storeId: string,
    @Query('query') query: string,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    const data = await this.rentalsService!.lookupStoreCustomer(storeId, query, req.user);
    return {
      success: true,
      data,
    };
  }

  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Chủ/Quản lý cửa hàng thực hiện hoàn tiền cọc thuê nút cho khách hàng' })
  @Roles('STORE_OWNER', 'STORE_MANAGER')
  @HttpCode(HttpStatus.OK)
  @Post('rentals/:rentalId/refund-deposit')
  async refundStoreDeposit(
    @Param('storeId') storeId: string,
    @Param('rentalId') rentalId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    body: RefundStoreDepositDto,
    @Request() req: any,
  ) {
    validatePathId(storeId, 'storeId');
    validatePathId(rentalId, 'rentalId');
    const data = await this.rentalsService!.refundStoreDeposit(storeId, rentalId, body?.note, req.user);
    return {
      success: true,
      message:
        data.status === 'REFUNDED'
          ? 'Đã hoàn tiền cọc thuê nút cho khách hàng thành công'
          : 'Đã duyệt lệnh hoàn tiền cọc qua PayOS, hệ thống đang xử lý chi trả',
      data,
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
