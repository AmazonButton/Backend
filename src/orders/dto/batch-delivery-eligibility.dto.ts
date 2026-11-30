import {
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsString,
  IsOptional,
  IsNumber,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';

export class BatchDeliveryEligibilityDto {
  @IsArray({ message: 'storeIds phải là một mảng' })
  @ArrayMinSize(1, { message: 'Vui lòng truyền ít nhất 1 cửa hàng' })
  @ArrayMaxSize(30, { message: 'Tối đa 30 cửa hàng mỗi lần kiểm tra' })
  @IsString({ each: true, message: 'Mỗi storeId phải là chuỗi' })
  storeIds: string[];

  @IsOptional()
  @IsString({ message: 'addressId phải là chuỗi' })
  addressId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Vĩ độ (latitude) phải là số' })
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Kinh độ (longitude) phải là số' })
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  requestKey?: string;
}
