import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateReturnRequestDto {
  @IsOptional()
  @IsString({ message: 'buttonId phải là chuỗi định danh' })
  buttonId?: string;

  @IsOptional()
  @IsString({ message: 'Lý do trả nút phải là chuỗi' })
  @MaxLength(500, { message: 'Lý do trả nút tối đa 500 ký tự' })
  reason?: string;
}

export class ConfirmReturnReceiptDto {
  @IsOptional()
  @IsString({ message: 'Ghi chú kiểm tra thiết bị phải là chuỗi' })
  @MaxLength(500, { message: 'Ghi chú kiểm tra thiết bị tối đa 500 ký tự' })
  inspectionNote?: string;

  @IsOptional()
  @IsIn(['GOOD', 'MINOR_DAMAGE', 'SEVERE_DAMAGE'], {
    message: 'Tình trạng thiết bị phải là GOOD, MINOR_DAMAGE hoặc SEVERE_DAMAGE',
  })
  condition?: 'GOOD' | 'MINOR_DAMAGE' | 'SEVERE_DAMAGE';

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Phần trăm khấu trừ phải là số' })
  @Min(0, { message: 'Phần trăm khấu trừ tối thiểu 0%' })
  @Max(100, { message: 'Phần trăm khấu trừ tối đa 100%' })
  deductionPercent?: number;

  @IsOptional()
  @IsBoolean({ message: 'autoPayout phải là boolean' })
  autoPayout?: boolean;
}

export class ListReturnRequestsQueryDto {
  @IsOptional()
  @IsIn(['PENDING_RECEIPT', 'RECEIVED', 'ALL'], { message: 'Trạng thái lọc trả nút không hợp lệ' })
  status?: 'PENDING_RECEIPT' | 'RECEIVED' | 'ALL';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  page?: string | number;

  @IsOptional()
  pageSize?: string | number;

  @IsOptional()
  limit?: string | number;
}
