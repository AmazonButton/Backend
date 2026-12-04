import { IsNotEmpty, IsInt, Min, Max, IsOptional, IsIn, IsString, MaxLength } from 'class-validator';

export class CreateRentalOrderDto {
  @IsNotEmpty()
  packageId: string | number;

  @IsOptional()
  @IsInt({ message: 'Số tháng thuê phải là số nguyên' })
  @Min(1, { message: 'Số tháng thuê tối thiểu là 1 tháng' })
  @Max(12, { message: 'Thời gian thuê ban đầu tối đa là 12 tháng' })
  monthsRented?: number;

  @IsOptional()
  @IsIn(['PAYOS', 'CASH_STORE'], { message: 'Phương thức thanh toán phải là PAYOS hoặc CASH_STORE' })
  paymentMethod?: 'PAYOS' | 'CASH_STORE';

  @IsOptional()
  pickupStoreId?: string | number;

  @IsOptional()
  collectingStoreId?: string | number;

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

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
