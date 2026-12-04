import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateStoreRentalDto {
  @IsOptional()
  customerId?: string | number;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  customerPhone?: string;

  @IsOptional()
  @IsEmail({}, { message: 'Email khách hàng không hợp lệ' })
  @MaxLength(150)
  customerEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  recipientName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  recipientPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  deliveryAddress?: string;

  @IsNotEmpty({ message: 'Vui lòng chọn gói thuê nút' })
  packageId: string | number;

  @IsOptional()
  @IsInt({ message: 'Số lượng nút thuê phải là số nguyên' })
  @Min(1, { message: 'Số lượng nút thuê tối thiểu là 1' })
  @Max(100, { message: 'Số lượng nút thuê tối đa là 100' })
  buttonQuantity?: number;

  @IsOptional()
  @IsIn(['CASH_STORE'], {
    message: 'Cửa hàng chỉ hỗ trợ phương thức thu tiền mặt tại quầy (CASH_STORE) và cấn trừ ví cửa hàng',
  })
  paymentMethod?: 'CASH_STORE';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  returnUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  cancelUrl?: string;
}

export class HandoverActivateStoreRentalDto {
  @IsArray({ message: 'Danh sách buttonIds phải là mảng' })
  @ArrayMinSize(1, { message: 'Vui lòng chọn ít nhất 1 nút bấm để gắn' })
  @ArrayMaxSize(100, { message: 'Số lượng nút gắn tối đa là 100' })
  buttonIds: Array<string | number>;
}

export class RefundStoreDepositDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
