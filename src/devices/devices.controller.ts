import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  Request,
  Inject,
  ValidationPipe,
} from '@nestjs/common';
import { DevicesService } from './devices.service';
import { OrdersService } from '../orders/orders.service';
import { RentalsService } from '../rentals/rentals.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { DeviceQueryDto } from './dto/device-query.dto';
import { buildPaginatedResponse } from '../common/utils/pagination.helper';
import {
  RegisterDeviceDto,
  BulkImportDevicesDto,
  BatchGenerateDevicesDto,
  AssignProductDto,
  CustomerUpdateConfigDto,
  AllocateStoreDto,
  LookupCodeDto,
  ConfigureByCodeDto,
  UpdateDeviceDto,
  PairDeviceDto,
  ClaimLegacyDto,
  AssignDeviceDto,
  UpdateConfigDto,
  BleClaimDeviceDto,
  ExtendWarrantyDto,
  UpdateBehaviorDto,
  UpdateBatteryDto,
  UpdateDeviceStatusDto,
  SimulatePressDto,
  UpdateDeviceKeymapDto,
} from './dto/devices.dto';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('devices')
export class DevicesController {
  constructor(
    @Inject(DevicesService) private readonly devicesService: DevicesService,
    @Inject(OrdersService) private readonly ordersService: OrdersService,
    @Inject(RentalsService) private readonly rentalsService: RentalsService,
  ) {}

  @Get('fleet/stats')
  async getFleetStats(@Request() req: any) {
    const data = await this.devicesService.getFleetStats(req.user);
    return { success: true, data };
  }

  @Get()
  async list(
    @Request() req: any,
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: DeviceQueryDto,
  ) {
    const result = await this.devicesService.list(req.user, query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách thiết bị thành công',
    );
  }

  @Post()
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async register(@Body() body: RegisterDeviceDto, @Request() req: any) {
    const data = await this.devicesService.registerDevice(body, req.user);
    return { success: true, message: 'Đăng ký thiết bị thành công!', data };
  }

  @Post('bulk-import')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async bulkImport(@Body() body: BulkImportDevicesDto, @Request() req: any) {
    return this.devicesService.bulkImport(body, req.user);
  }

  /**
   * Super Admin / System Admin / Admin / System Staff tạo lô nút bấm trống vào kho tổng
   */
  @Post('batch-generate')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF')
  async batchGenerate(@Body() body: BatchGenerateDevicesDto, @Request() req: any) {
    return this.devicesService.batchGenerateBlankDevices(body, req.user);
  }

  /**
   * Super Admin / System Admin / Admin / System Staff lấy danh sách nút trống chưa phân bổ (có phân trang & tìm kiếm)
   */
  @Get('unassigned')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF')
  async getUnassigned(
    @Query(new ValidationPipe({ transform: true, whitelist: true })) query: DeviceQueryDto,
  ) {
    const result = await this.devicesService.getUnassignedDevices(query);
    return buildPaginatedResponse(
      result.items,
      result.total,
      result.page,
      result.pageSize,
      'Lấy danh sách nút chưa phân bổ thành công',
    );
  }

  /**
   * Super Admin / System Admin / Admin / System Staff phân phối danh sách nút cho Cửa hàng
   */
  @Post('allocate-store')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF')
  async allocateToStore(@Body() body: AllocateStoreDto, @Request() req: any) {
    return this.devicesService.allocateDevicesToStore(body, req.user);
  }

  /**
   * Search device by 6-digit PIN, Device ID, or QR Payload without MAC
   */
  @Post('lookup-code')
  async lookupCode(@Body() body: LookupCodeDto) {
    const data = await this.devicesService.lookupByCode(body.code);
    return { success: true, data };
  }

  /**
   * Pair / Claim / Configure device directly by Code or QR Payload (No MAC needed)
   */
  @Post('configure-by-code')
  async configureByCode(@Body() body: ConfigureByCodeDto, @Request() req: any) {
    return this.devicesService.configureByCode(body, req.user);
  }

  /**
   * Super Admin / System Admin / Admin / System Staff lấy thông tin hmacSecret để nạp firmware ESP32-S3
   */
  @Get(':id/credentials')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF')
  async getCredentials(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.getDeviceCredentials(id, req.user);
    return { success: true, message: 'Lấy thông tin nạp mạch thiết bị thành công', data };
  }

  @Get(':id')
  async getById(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.getById(id, req.user);
    return { success: true, data };
  }

  @Patch(':id')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async update(@Param('id') id: string, @Body() body: UpdateDeviceDto, @Request() req: any) {
    const data = await this.devicesService.update(id, body, req.user);
    return { success: true, message: 'Cập nhật thiết bị thành công', data };
  }

  @Delete(':id')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async remove(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.remove(id, req.user);
    return data;
  }

  @Post(':id/pair')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async pair(@Param('id') id: string, @Body() body: PairDeviceDto, @Request() req: any) {
    const data = await this.devicesService.pair(id, body, req.user);
    return { success: true, message: 'Ghép nối thiết bị thành công!', data };
  }

  @Post(':id/re-pair')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async repair(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.repair(id, req.user);
    return { success: true, message: 'Đã tạo lại mã QR và token ghép nối mới', data };
  }

  @Post(':id/assign-product')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async assignProduct(@Param('id') id: string, @Body() body: AssignProductDto, @Request() req: any) {
    return this.devicesService.assignProduct(id, body, req.user);
  }

  @Delete(':id/product')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async unassignProduct(@Param('id') id: string, @Request() req: any) {
    return this.devicesService.unassignProduct(id, req.user);
  }

  @Post(':id/disable')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async disable(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.disable(id, req.user);
    return { success: true, message: 'Đã vô hiệu hóa thiết bị', data };
  }

  @Post(':id/enable')
  @Roles('ADMIN', 'SUPER_ADMIN', 'SYSTEM_ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async enable(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.enable(id, req.user);
    return { success: true, message: 'Đã kích hoạt thiết bị', data };
  }

  @Get(':id/telemetry')
  async getTelemetry(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.getTelemetry(id, req.user);
    return { success: true, data };
  }

  @Get(':id/audit-logs')
  async getAuditLogs(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.getAuditLogs(id, req.user);
    return { success: true, data };
  }

  @Get(':id/history')
  @Roles('SUPER_ADMIN', 'SYSTEM_ADMIN', 'ADMIN', 'SYSTEM_STAFF', 'STORE_OWNER')
  async getLifecycleHistory(@Param('id') id: string, @Request() req: any) {
    const data = await this.devicesService.getDeviceLifecycleHistory(id, req.user);
    return { success: true, data };
  }

  // --- Backward Compatibility Endpoints ---
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post('claim')
  async claim(@Request() req: any, @Body() body: ClaimLegacyDto) {
    const data = await this.devicesService.claim(
      body.deviceId,
      body.claimCode,
      req.user.storeId,
      req.user,
    );
    return { success: true, message: 'Kích hoạt thiết bị thành công!', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Post(':id/assign')
  async assign(@Param('id') id: string, @Body() body: AssignDeviceDto, @Request() req: any) {
    const data = await this.devicesService.assign(id, body, req.user.storeId, req.user.id);
    return { success: true, message: 'Gán nút bấm thành công!', data };
  }

  @Put(':id/config')
  async updateConfig(@Param('id') id: string, @Body() body: UpdateConfigDto, @Request() req: any) {
    const data = await this.devicesService.updateConfig(id, body, req.user);
    return { success: true, message: 'Cập nhật cấu hình thành công', data };
  }

  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Patch(':id/status')
  async toggleStatus(@Param('id') id: string, @Body() body: UpdateDeviceStatusDto, @Request() req: any) {
    const data = await this.devicesService.toggleStatus(id, body.status, req.user);
    return { success: true, message: `Trạng thái đã chuyển sang ${body.status}`, data };
  }

  /**
   * Khách hàng (Customer) nhận quyền sở hữu nút vật lý chưa có chủ sau khi đã xác nhận kết nối BLE trực tiếp.
   */
  @Roles('CUSTOMER')
  @Post(':id/ble-claim')
  async bleClaim(@Param('id') id: string, @Body() body: BleClaimDeviceDto, @Request() req: any) {
    const data = await this.devicesService.claimViaBle(id, body, req.user);
    return { success: true, message: 'Liên kết thiết bị qua Bluetooth thành công!', data };
  }

  /**
   * Khách hàng (User) tự cấu hình nút bấm của mình:
   * Sửa tên nút, chọn lại sản phẩm (trong cùng Store), đổi số lượng, bật/tắt nút.
   */
  @Roles('CUSTOMER', 'SUPER_ADMIN')
  @Put(':id/customer-config')
  async customerUpdateConfig(@Param('id') id: string, @Body() body: CustomerUpdateConfigDto, @Request() req: any) {
    const data = await this.devicesService.customerUpdateConfig(id, body, req.user);
    return { success: true, message: 'Cấu hình nút bấm thành công!', data };
  }

  /**
   * Cấu hình bàn phím 4x4 (9 phím đa sản phẩm, đa cửa hàng trong bán kính 5km)
   */
  @Roles('CUSTOMER', 'STORE_OWNER', 'SYSTEM_STAFF', 'SUPER_ADMIN')
  @Put(':id/keymap')
  async updateKeymap(@Param('id') id: string, @Body() body: UpdateDeviceKeymapDto, @Request() req: any) {
    const data = await this.devicesService.updateKeymap(id, body, req.user);
    return { success: true, message: 'Cập nhật cấu hình phím nút bấm thành công!', data };
  }

  /**
   * Cập nhật / Sạc / Thay pin cho nút bấm
   */
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Patch(':id/battery')
  async updateBattery(@Param('id') id: string, @Body() body: UpdateBatteryDto, @Request() req: any) {
    const data = await this.devicesService.updateBattery(id, body.batteryLevel, req.user);
    return { success: true, message: 'Cập nhật pin thiết bị thành công!', data };
  }

  /**
   * Gia hạn thời hạn sử dụng / hạn bảo hành cho nút bấm
   */
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Patch(':id/extend-warranty')
  async extendWarranty(@Param('id') id: string, @Body() body: ExtendWarrantyDto, @Request() req: any) {
    const data = await this.devicesService.extendWarranty(id, body, req.user);
    return { success: true, message: 'Gia hạn thời hạn sử dụng thành công!', data };
  }

  /**
   * Bật / Tắt trạng thái còn xài hay không của nút bấm
   */
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Patch(':id/toggle-active')
  async toggleActive(@Param('id') id: string, @Body() body: UpdateDeviceStatusDto, @Request() req: any) {
    const data = await this.devicesService.toggleDeviceStatus(id, body.status, req.user);
    return { success: true, message: `Đã chuyển trạng thái thiết bị sang ${data.status}`, data };
  }

  /**
   * Cấu hình hành vi nút bấm (SmartSupply Behavior Designer)
   */
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Put(':id/behavior')
  async updateBehavior(@Param('id') id: string, @Body() body: UpdateBehaviorDto, @Request() req: any) {
    const data = await this.devicesService.updateBehavior(id, body, req.user);
    return { success: true, message: 'Cập nhật hành vi nút bấm thành công!', data };
  }

  /**
   * Mô phỏng bấm nút gửi tín hiệu cho server
   */
  @Post(':id/simulate-press')
  async simulatePress(@Param('id') id: string, @Body() body: SimulatePressDto, @Request() req: any) {
    return this.ordersService.simulateButtonPress({ deviceId: id, ...body }, req.user);
  }

  /**
   * Customer submits a button return request directly from the device detail view
   * so the button enters Staff's "Nhận nút trả" (PENDING_RECEIPT) queue.
   */
  @Post(':id/return-requests')
  @Roles('CUSTOMER')
  async requestDeviceReturn(@Param('id') id: string, @Request() req: any) {
    const data = await this.rentalsService.createDeviceReturnRequest(id, req.user);
    return {
      success: true,
      message: 'Đã gửi yêu cầu trả nút! Nhân viên sẽ tiếp nhận tại mục Nhận nút trả.',
      data,
    };
  }

  /**
   * Theo dõi trạng thái kho nút của Store:
   * - Trong kho Store (ALLOCATED_TO_STORE)
   * - Đang treo trên cửa hàng (deployedOnStoreCatalog)
   * - Đang được User thuê (IN_CUSTOMER_CUSTODY)
   */
  @Roles('STORE_OWNER', 'SYSTEM_STAFF', 'ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN')
  @Get('stores/:storeId/inventory')
  async getStoreDeviceInventory(
    @Param('storeId') storeId: string,
    @Request() req: any,
  ) {
    const data = await this.devicesService.getStoreDeviceInventory(storeId, req.user);
    return {
      success: true,
      message: 'Lấy thông tin kho nút của cửa hàng thành công',
      data,
    };
  }
}
