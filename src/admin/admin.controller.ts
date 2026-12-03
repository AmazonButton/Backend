import { Controller, Get, Post, Put, Patch, Delete, Param, Body, UseGuards, Request, Inject, Optional, Query, BadRequestException, ValidationPipe } from '@nestjs/common';
import { AdminService } from './admin.service';
import { PaymentRefundsService } from '../payments/payment-refunds.service';
import { StoreSubscriptionsService } from '../store-subscriptions/store-subscriptions.service';
import { AdminStoreSubscriptionsOverviewQueryDto } from '../store-subscriptions/dto/admin-store-subscriptions-overview-query.dto';
import { CashflowQueryDto } from '../common/cashflow/cashflow-query.dto';
import {
  AdminListPaymentRefundObligationsQueryDto,
  InitiatePaymentRefundPayoutDto,
} from '../payments/dto/refund-obligation.dto';
import { GrantPlatformRoleDto, RevokePlatformRoleDto, UpdateUserRoleDto } from './dto/update-user-role.dto';
import { UpdateAdminStoreDto } from './dto/update-admin-store.dto';
import { CreateSubscriptionPlanDto, UpdateSubscriptionPlanDto } from './dto/plans.dto';
import { CreateRentalPackageDto, UpdateRentalPackageDto } from './dto/rental-packages.dto';
import { CreatePayosBatchPayoutDto, EstimatePayoutCreditDto, ListPayosPayoutsQueryDto } from './dto/payos-payout.dto';
import {
  AdminDashboardQueryDto,
  AdminTimeseriesAnalyticsQueryDto,
  AdminStoresLeaderboardQueryDto,
} from './dto/admin-analytics-query.dto';
import {
  AdminStoresQueryDto,
  AdminUsersQueryDto,
  AdminWithdrawalQueryDto,
} from './dto/admin-list-query.dto';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { buildPaginatedResponse } from '../common/utils/pagination.helper';
import { WalletMapper } from '../store-wallet/mappers/wallet.mapper';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPER_ADMIN')
@Controller('admin')
export class AdminController {
  constructor(
    @Inject(AdminService) private readonly adminService: AdminService,
    @Optional() @Inject(PaymentRefundsService) private readonly paymentRefundsService?: PaymentRefundsService,
    @Optional() @Inject(StoreSubscriptionsService) private readonly storeSubscriptionsService?: StoreSubscriptionsService,
  ) {}

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('stores/pending')
  async listPendingStores(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: PaginationQueryDto,
  ) {
    const result = await this.adminService.listPendingStores(query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách cửa hàng chờ duyệt thành công',
    );
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('stores')
  async listStores(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: AdminStoresQueryDto,
  ) {
    const result = await this.adminService.listAllStores(query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách cửa hàng thành công',
    );
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Patch('stores/:id')
  async updateStore(
    @Param('id') id: string,
    @Body() dto: UpdateAdminStoreDto,
    @Request() req: any,
  ) {
    const data = await this.adminService.updateStoreById(id, dto, req.user);
    return { success: true, message: 'Cập nhật thông tin cửa hàng thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Post('stores/:id/approve')
  async approveStore(@Param('id') id: string, @Request() req: any) {
    const data = await this.adminService.approveStore(id, req.user);
    return { success: true, message: 'Đã phê duyệt cửa hàng thành công!', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Post('stores/:id/reject')
  async rejectStore(@Param('id') id: string, @Body('reason') reason: string, @Request() req: any) {
    const data = await this.adminService.rejectStore(id, reason, req.user);
    return { success: true, message: 'Đã từ chối cửa hàng', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('stats')
  async getStats() {
    const data = await this.adminService.getSystemStats();
    return { success: true, data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('audit-logs')
  async listAuditLogs(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: PaginationQueryDto,
  ) {
    const result = await this.adminService.listAuditLogs(query);
    return {
      success: true,
      data: {
        orderLogs: result.orderLogs,
        priceLogs: result.priceLogs,
      },
      pagination: result.pagination,
    };
  }

  @Get('users')
  async listUsers(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: AdminUsersQueryDto,
  ) {
    const result = await this.adminService.listUsers(query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách người dùng thành công',
    );
  }

  @Post('users/:id/toggle-status')
  async toggleUserStatus(@Param('id') id: string, @Request() req: any) {
    const data = await this.adminService.toggleUserStatus(id, undefined, req?.user);
    return { success: true, message: 'Đã cập nhật trạng thái tài khoản', data };
  }

  @Post('users/:id/role')
  async updateUserRole(@Param('id') id: string, @Body() body: UpdateUserRoleDto, @Request() req: any) {
    return this.adminService.updateUserRole(id, body.role, req.user, body.reason);
  }

  @Get('platform-memberships')
  async listPlatformMemberships(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('roleCode') roleCode?: string,
  ) {
    const parsedPage = Math.max(1, Number(page) || 1);
    const parsedPageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
    const result = await this.adminService.listPlatformMemberships({
      page: parsedPage,
      pageSize: parsedPageSize,
      status,
      roleCode,
    });
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách phân quyền hệ thống thành công',
    );
  }

  @Post('users/:id/platform-role')
  async grantPlatformRole(
    @Param('id') id: string,
    @Body() body: GrantPlatformRoleDto,
    @Request() req: any,
  ) {
    const data = await this.adminService.grantPlatformRole(id, body.roleCode, req.user, body.reason);
    return {
      success: true,
      message: `Đã cấp vai trò hệ thống ${body.roleCode}`,
      data,
    };
  }

  @Delete('users/:id/platform-role')
  async revokePlatformRole(
    @Param('id') id: string,
    @Body() body: RevokePlatformRoleDto,
    @Request() req: any,
  ) {
    const data = await this.adminService.revokePlatformRole(id, req.user, body?.reason);
    return {
      success: true,
      message: 'Đã thu hồi vai trò hệ thống thành công',
      data,
    };
  }

  // Plans
  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Post('plans')
  async createPlan(@Body() body: CreateSubscriptionPlanDto) {
    const data = await this.adminService.createSubscriptionPlan(body);
    return { success: true, message: 'Tạo gói cước thành công!', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('plans')
  async listPlans() {
    const data = await this.adminService.listSubscriptionPlans();
    return { success: true, data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Put('plans/:id')
  async updatePlan(@Param('id') id: string, @Body() body: UpdateSubscriptionPlanDto) {
    const data = await this.adminService.updateSubscriptionPlan(id, body);
    return { success: true, message: 'Cập nhật gói cước thành công!', data };
  }

  // Rental Packages
  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Post('rentals/packages')
  async createRentalPackage(@Body() body: CreateRentalPackageDto) {
    const data = await this.adminService.createRentalPackage(body);
    return { success: true, message: 'Tạo gói thuê nút IoT thành công!', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('rentals/packages')
  async listRentalPackages() {
    const data = await this.adminService.listRentalPackages();
    return { success: true, data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Put('rentals/packages/:id')
  async updateRentalPackage(@Param('id') id: string, @Body() body: UpdateRentalPackageDto) {
    const data = await this.adminService.updateRentalPackage(id, body);
    return { success: true, message: 'Cập nhật gói thuê nút thành công!', data };
  }

  // Withdrawals
  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('withdrawals')
  async listAllWithdrawals(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: AdminWithdrawalQueryDto,
  ) {
    const result = await this.adminService.listAllWithdrawals(query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách yêu cầu rút tiền thành công',
    );
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('withdrawals/:id')
  async getWithdrawalById(@Param('id') id: string) {
    const data = await this.adminService.getWithdrawalById(id);
    return { success: true, message: 'Lấy chi tiết yêu cầu rút tiền thành công', data: WalletMapper.toWithdrawalDto(data) };
  }

  /**
   * @deprecated Endpoint này đã bị vô hiệu hóa để bảo đảm tính toàn vẹn tài chính. Mọi khoản rút tiền phải qua PayOS Payout (/withdrawals/:id/payout).
   */
  @Post('withdrawals/:id/transfer')
  async confirmTransfer(
    @Param('id') id: string,
    @Body('transferEvidenceUrl') transferEvidenceUrl: string,
    @Request() req: any
  ) {
    throw new BadRequestException({
      success: false,
      errorCode: 'MANUAL_TRANSFER_DEPRECATED',
      message:
        'Phương thức chuyển khoản thủ công đã bị vô hiệu hóa. Trạng thái rút tiền chỉ được xử lý qua PayOS Payout (POST /api/v1/admin/withdrawals/:id/payout).',
    });
  }

  @Post('withdrawals/:id/reject')
  async rejectWithdrawal(
    @Param('id') id: string,
    @Body('reason') reason: string,
    @Request() req: any
  ) {
    const data = await this.adminService.rejectWithdrawal(id, reason, req.user);
    return { success: true, message: 'Đã từ chối và hoàn tiền vào ví cửa hàng!', data: WalletMapper.toWithdrawalDto(data) };
  }
  // PayOS Payout Admin Controls
  @Get('payos/payout-balance')
  async getPayoutBalance() {
    const data = await this.adminService.getPayosPayoutBalance();
    return { success: true, data };
  }

  @Post('withdrawals/:id/payout')
  async payoutViaPayOS(@Param('id') id: string, @Request() req: any) {
    const data = await this.adminService.payoutViaPayOS(id, req.user);
    return { success: true, message: 'Đã gửi lệnh chi tiền PayOS thành công!', data: WalletMapper.toWithdrawalDto(data) };
  }

  @Post('withdrawals/:id/sync-payout')
  async syncPayoutStatus(@Param('id') id: string) {
    const data = await this.adminService.syncPayoutStatus(id);
    return {
      success: true,
      message: data.message || 'Đã đồng bộ trạng thái chi tiền PayOS!',
      data: {
        withdrawal: data.withdrawal,
        reconciliation: data.reconciliation,
      },
    };
  }

  @Post('payos/payouts/batch')
  async createBatchPayout(@Body() body: CreatePayosBatchPayoutDto) {
    const res = await this.adminService.createBatchPayout(body);
    return { success: true, message: 'Đã gửi lệnh chi theo lô PayOS!', data: res?.data || res };
  }

  @Post('payos/payouts/estimate-credit')
  async estimatePayoutCredit(@Body() body: EstimatePayoutCreditDto) {
    const res = await this.adminService.estimatePayoutCredit(body);
    return { success: true, data: res?.data || res };
  }

  @Get('payos/payouts')
  async listPayosPayouts(@Query() query: ListPayosPayoutsQueryDto) {
    const res = await this.adminService.listPayosPayouts(query);
    return { success: true, data: res?.data || res };
  }

  @Roles('SUPER_ADMIN')
  @Get('payment-refunds/obligations')
  async listPaymentRefundObligations(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: AdminListPaymentRefundObligationsQueryDto,
    @Request() req: any,
  ) {
    if (!this.paymentRefundsService) {
      throw new BadRequestException('PaymentRefundsService chưa sẵn sàng');
    }
    const result = await this.paymentRefundsService.listObligations(query, req.user);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách nghĩa vụ hoàn tiền PayOS thành công',
    );
  }

  @Roles('SUPER_ADMIN')
  @Get('payment-refunds/obligations/:id')
  async getPaymentRefundObligation(@Param('id') id: string, @Request() req: any) {
    if (!this.paymentRefundsService) {
      throw new BadRequestException('PaymentRefundsService chưa sẵn sàng');
    }
    const data = await this.paymentRefundsService.getObligationById(id, req.user);
    return { success: true, message: 'Lấy chi tiết nghĩa vụ hoàn tiền thành công', data };
  }

  @Roles('SUPER_ADMIN')
  @Post('payment-refunds/obligations/:id/payout')
  async initiatePaymentRefundPayout(
    @Param('id') id: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true })) body: InitiatePaymentRefundPayoutDto,
    @Request() req: any,
  ) {
    if (!this.paymentRefundsService) {
      throw new BadRequestException('PaymentRefundsService chưa sẵn sàng');
    }
    const data = await this.paymentRefundsService.initiateObligationPayout(id, body, req.user);
    return { success: true, message: 'Đã xử lý yêu cầu chi hoàn tiền PayOS', data };
  }

  @Roles('SUPER_ADMIN')
  @Post('payment-refunds/obligations/:id/sync')
  async syncPaymentRefundObligation(@Param('id') id: string, @Request() req: any) {
    if (!this.paymentRefundsService) {
      throw new BadRequestException('PaymentRefundsService chưa sẵn sàng');
    }
    const data = await this.paymentRefundsService.syncObligationStatus(id, req.user);
    return { success: true, message: 'Đã đồng bộ trạng thái đối soát hoàn tiền PayOS', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('dashboard')
  async getDashboard(@Query() query: AdminDashboardQueryDto) {
    const data = await this.adminService.getDashboard(query);
    return { success: true, message: 'Lấy dữ liệu dashboard quản trị thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/revenue')
  async getRevenueAnalytics(@Query() query: AdminTimeseriesAnalyticsQueryDto) {
    const data = await this.adminService.getRevenueAnalytics(query);
    return { success: true, message: 'Lấy dữ liệu phân tích doanh thu thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/growth')
  async getGrowthAnalytics(@Query() query: AdminTimeseriesAnalyticsQueryDto) {
    const data = await this.adminService.getGrowthAnalytics(query);
    return { success: true, message: 'Lấy dữ liệu phân tích tăng trưởng thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/operations')
  async getOperationsAnalytics() {
    const data = await this.adminService.getOperationsAnalytics();
    return { success: true, message: 'Lấy dữ liệu vận hành hệ thống thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('store-subscriptions/overview')
  async getStoreSubscriptionsOverview(
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    query: AdminStoreSubscriptionsOverviewQueryDto,
  ) {
    if (!this.storeSubscriptionsService) {
      throw new BadRequestException('StoreSubscriptionsService chưa sẵn sàng');
    }
    const result = await this.storeSubscriptionsService.getAdminSubscriptionsOverview(query);
    return {
      success: true,
      message: 'Lấy tổng quan gói dịch vụ cửa hàng thành công',
      data: result.data,
      pagination: result.pagination,
    };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/stores')
  async getStoresLeaderboard(@Query() query: AdminStoresLeaderboardQueryDto) {
    const result = await this.adminService.getStoresLeaderboard(query);
    return {
      success: true,
      message: 'Lấy bảng xếp hạng cửa hàng thành công',
      data: result.stores,
      pagination: result.pagination,
    };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/cashflow')
  async getAdminCashflow(@Query() query?: CashflowQueryDto) {
    const data = await this.adminService.getAdminCashflow(query);
    return { success: true, message: 'Lấy báo cáo thu chi nền tảng thành công', data };
  }

  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN')
  @Get('analytics/reconciliation')
  async getAdminReconciliation(
    @Query('type') type: string,
    @Query() query?: CashflowQueryDto,
  ) {
    const result = await this.adminService.getAdminReconciliation(type, query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy dữ liệu đối soát thành công',
    );
  }
}
