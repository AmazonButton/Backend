import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateNested,
} from 'class-validator';
import { IsPositiveBigIntIdConstraint } from '../../devices/dto/provisioning.dto';

export class IotConfigKeymapSlotDto {
  @IsString({ message: 'keyCode phải là chuỗi ký tự' })
  @Matches(/^[1-9]$/, { message: 'keyCode chỉ chấp nhận phím từ "1" đến "9"' })
  keyCode: string;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'storeId phải là mã số nguyên dương hợp lệ' })
  storeId?: string | number;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'productId phải là mã số nguyên dương hợp lệ' })
  productId?: string | number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'quantity phải là số nguyên' })
  @Min(1, { message: 'quantity tối thiểu là 1' })
  @Max(99, { message: 'quantity tối đa là 99' })
  quantity?: number;

  @IsOptional()
  @IsString({ message: 'label phải là chuỗi ký tự' })
  @MaxLength(64, { message: 'label tối đa 64 ký tự' })
  label?: string;

  @IsOptional()
  @IsBoolean({ message: 'enabled phải là boolean' })
  enabled?: boolean;
}

export class UpdateIotConfigDto {
  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'activeStoreId phải là mã số nguyên dương hợp lệ' })
  activeStoreId?: string | number;

  @IsOptional()
  @IsString({ message: 'keyCode phải là chuỗi ký tự' })
  @Matches(/^[1-9]$/, { message: 'keyCode chỉ chấp nhận phím từ "1" đến "9"' })
  keyCode?: string;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'storeId phải là mã số nguyên dương hợp lệ' })
  storeId?: string | number;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'productId phải là mã số nguyên dương hợp lệ' })
  productId?: string | number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'quantity phải là số nguyên' })
  @Min(1, { message: 'quantity tối thiểu là 1' })
  @Max(99, { message: 'quantity tối đa là 99' })
  quantity?: number;

  @IsOptional()
  @IsArray({ message: 'keymap phải là mảng cấu hình phím' })
  @ArrayMaxSize(9, { message: 'Tối đa 9 phím cho mỗi Kit' })
  @ValidateNested({ each: true })
  @Type(() => IotConfigKeymapSlotDto)
  keymap?: IotConfigKeymapSlotDto[];
}
