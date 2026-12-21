import {
  IsNotEmpty,
  IsString,
  MaxLength,
  Matches,
  IsOptional,
  IsEnum,
  IsNumber,
  IsInt,
  Min,
  Max,
  Validate,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsPositiveBigIntIdConstraint } from '../../devices/dto/provisioning.dto';

export enum IotEventType {
  SINGLE_PRESS = 'SINGLE_PRESS',
  DOUBLE_PRESS = 'DOUBLE_PRESS',
  LONG_PRESS = 'LONG_PRESS',
  KEYPAD_ORDER = 'KEYPAD_ORDER',
  HEARTBEAT = 'HEARTBEAT',
  CANCEL = 'CANCEL',
  FACTORY_RESET = 'FACTORY_RESET',
  HARDWARE_FAULT = 'HARDWARE_FAULT',
  BUTTON_STUCK = 'BUTTON_STUCK',
  CHILD_SPAM_DETECTED = 'CHILD_SPAM_DETECTED',
}

export enum IotPaymentMethod {
  COD = 'COD',
  PAYOS = 'PAYOS',
}

export class IotEventDto {
  @IsNotEmpty({ message: 'Thiếu trường requestId' })
  @IsString({ message: 'requestId phải là chuỗi ký tự' })
  @MaxLength(128, { message: 'requestId không được vượt quá 128 ký tự' })
  @Matches(/^[a-zA-Z0-9_\-\.:]+$/, { message: 'requestId chứa ký tự không hợp lệ' })
  requestId: string;

  @IsOptional()
  @IsEnum(IotEventType, { message: 'eventType không hợp lệ' })
  eventType?: IotEventType;

  @IsOptional()
  @IsString()
  action?: string;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'storeId phải là mã số nguyên dương hợp lệ' })
  storeId?: string | number;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'activeStoreId phải là mã số nguyên dương hợp lệ' })
  activeStoreId?: string | number;

  @IsOptional()
  @Validate(IsPositiveBigIntIdConstraint, { message: 'productId phải là mã số nguyên dương hợp lệ' })
  productId?: string | number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'quantity phải là số nguyên' })
  @Min(0, { message: 'quantity tối thiểu là 0' })
  @Max(99, { message: 'quantity tối đa là 99' })
  quantity?: number;

  @IsOptional()
  @IsString({ message: 'keyCode phải là chuỗi ký tự' })
  @Matches(/^[1-9]$/, { message: 'keyCode chỉ chấp nhận phím từ "1" đến "9"' })
  keyCode?: string;

  @IsOptional()
  @IsNumber({}, { message: 'battery phải là số' })
  @Min(0, { message: 'battery tối thiểu 0%' })
  @Max(100, { message: 'battery tối đa 100%' })
  battery?: number;

  @IsOptional()
  @IsNumber({}, { message: 'rssi phải là số' })
  @Min(-150, { message: 'rssi không hợp lệ' })
  @Max(0, { message: 'rssi không hợp lệ' })
  rssi?: number;

  @IsOptional()
  @IsEnum(IotPaymentMethod, { message: 'paymentMethod chỉ chấp nhận COD hoặc PAYOS' })
  paymentMethod?: IotPaymentMethod;

  @IsOptional()
  @IsNumber({}, { message: 'shippingFee phải là số' })
  @Min(0, { message: 'shippingFee không được âm' })
  shippingFee?: number;

  @IsOptional()
  @IsString({ message: 'faultCode phải là chuỗi ký tự' })
  @MaxLength(128, { message: 'faultCode không được vượt quá 128 ký tự' })
  @Matches(/^[a-zA-Z0-9_\-\.:/ ]+$/, { message: 'faultCode chứa ký tự không hợp lệ' })
  faultCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pressCount phải là số nguyên' })
  @Min(0, { message: 'pressCount không được âm' })
  @Max(10000, { message: 'pressCount vượt quá giới hạn' })
  pressCount?: number;

  @IsOptional()
  @IsString({ message: 'ipAddress phải là chuỗi ký tự' })
  @MaxLength(64, { message: 'ipAddress tối đa 64 ký tự' })
  ipAddress?: string;

  @IsOptional()
  @IsString({ message: 'firmwareVersion phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'firmwareVersion tối đa 100 ký tự' })
  firmwareVersion?: string;
}

/**
 * Parses legacy/hybrid firmware action strings such as "KEY_3_QTY_5" or "KEY_3".
 * Returns null for non-keypad actions (e.g. "SINGLE_PRESS", "CANCEL").
 */
export function parseKeypadActionString(
  action?: unknown,
): { keyCode: string; quantity?: number } | null {
  if (typeof action !== 'string') return null;
  const trimmed = action.trim();
  const match = /^KEY_([1-9])(?:_QTY_(\d+))?$/i.exec(trimmed);
  if (!match) return null;
  return {
    keyCode: match[1],
    quantity: match[2] !== undefined ? Number(match[2]) : undefined,
  };
}
