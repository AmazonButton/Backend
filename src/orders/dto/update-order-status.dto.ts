import { IsNotEmpty, IsString, IsIn, IsOptional, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

export const VALID_ORDER_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'PREPARING',
  'READY_FOR_DELIVERY',
  'SHIPPING',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
  'REJECTED',
  'DELIVERY_FAILED',
] as const;

export type OrderStatusType = (typeof VALID_ORDER_STATUSES)[number];

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatusType, readonly OrderStatusType[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED', 'REJECTED'],
  CONFIRMED: ['PREPARING', 'CANCELLED', 'REJECTED'],
  PREPARING: ['READY_FOR_DELIVERY', 'CANCELLED'],
  READY_FOR_DELIVERY: ['SHIPPING', 'CANCELLED'],
  SHIPPING: ['DELIVERED', 'DELIVERY_FAILED', 'CANCELLED'],
  DELIVERY_FAILED: ['SHIPPING', 'CANCELLED'],
  DELIVERED: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  REJECTED: [],
};

export class UpdateOrderStatusDto {
  @IsNotEmpty({ message: 'Trạng thái đơn hàng không được để trống' })
  @IsString()
  @Transform(({ value }) => {
    if (typeof value === 'string') {
      const trimmed = value.trim().toUpperCase();
      // Chuẩn hóa alias frontend OUT_FOR_DELIVERY -> READY_FOR_DELIVERY
      if (trimmed === 'OUT_FOR_DELIVERY') {
        return 'READY_FOR_DELIVERY';
      }
      return trimmed;
    }
    return value;
  })
  @IsIn([...VALID_ORDER_STATUSES], {
    message: `Trạng thái phải là một trong: ${VALID_ORDER_STATUSES.join(', ')}`,
  })
  status: OrderStatusType;

  @IsOptional()
  @IsString({ message: 'Lý do cập nhật trạng thái phải là chuỗi ký tự' })
  @MaxLength(1000, { message: 'Lý do tối đa 1000 ký tự' })
  @Transform(({ value }) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    return value;
  })
  reason?: string;
}
