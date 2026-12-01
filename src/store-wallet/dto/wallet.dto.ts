import { IsNotEmpty, IsString, IsOptional, IsNumberString, Matches, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class TopupWalletDto {
  @Type(() => Number)
  @IsInt({ message: 'Số tiền nạp phải là số nguyên (VND)' })
  @Min(10000, { message: 'Số tiền nạp tối thiểu là 10.000đ' })
  @Max(50000000, { message: 'Số tiền nạp tối đa mỗi lần là 50.000.000đ' })
  amount: number;

  @IsOptional()
  @IsString()
  returnUrl?: string;

  @IsOptional()
  @IsString()
  cancelUrl?: string;
}

export class UpdateBankAccountDto {
  @IsString()
  @Matches(/^[0-9]{6}$/, { message: 'Mã BIN ngân hàng phải gồm 6 chữ số' })
  bankBin: string;

  @IsString()
  @IsNotEmpty()
  bankName: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^[0-9]{6,19}$/, { message: 'Số tài khoản phải gồm 6–19 chữ số' })
  bankAccountNumber: string;

  @IsString()
  @IsNotEmpty()
  bankAccountHolder: string;
}

export class StoreQueryDto {
  @IsOptional()
  @IsNumberString({}, { message: 'storeId query parameter must be a numeric string' })
  storeId?: string;
}

export class TransactionQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsNumberString({}, { message: 'storeId query parameter must be a numeric string' })
  storeId?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  fromDate?: string;

  @IsOptional()
  @IsString()
  toDate?: string;
}

export class WithdrawalQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsNumberString({}, { message: 'storeId query parameter must be a numeric string' })
  storeId?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  fromDate?: string;

  @IsOptional()
  @IsString()
  toDate?: string;
}
