import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { PaginationQueryDto } from '../dto/pagination-query.dto';
import { buildCashflowDateRange, CashflowGroupBy } from './cashflow-date.util';

@ValidatorConstraint({ name: 'cashflowDateRange', async: false })
export class CashflowDateRangeConstraint implements ValidatorConstraintInterface {
  validate(_value: string | undefined, args: ValidationArguments): boolean {
    const dto = args.object as CashflowQueryDto;
    try {
      buildCashflowDateRange(dto.fromDate, dto.toDate, dto.groupBy || 'month');
      return true;
    } catch {
      return false;
    }
  }

  defaultMessage(): string {
    return 'Khoảng ngày không hợp lệ; fromDate phải trước toDate và day/week tối đa 366 ngày';
  }
}

export class CashflowQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  fromDate?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  @Validate(CashflowDateRangeConstraint)
  toDate?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsIn(['day', 'week', 'month', 'year'], {
    message: 'groupBy phải là day, week, month hoặc year',
  })
  groupBy?: CashflowGroupBy = 'month';

  @IsOptional()
  @IsString()
  @Matches(/^[1-9]\d*$/, { message: 'storeId phải là số nguyên dương' })
  storeId?: string;

  @IsOptional()
  @IsString()
  refresh?: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  paymentMethod?: string;
}
