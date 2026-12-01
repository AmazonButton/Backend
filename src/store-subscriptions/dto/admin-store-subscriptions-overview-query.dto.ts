import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export type AdminStoreSubscriptionFilter = 'ALL' | 'SUBSCRIBED' | 'UNSUBSCRIBED';

export class AdminStoreSubscriptionsOverviewQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['ALL', 'SUBSCRIBED', 'UNSUBSCRIBED'], {
    message: 'filter phải là ALL, SUBSCRIBED hoặc UNSUBSCRIBED',
  })
  filter?: AdminStoreSubscriptionFilter = 'ALL';

  @IsOptional()
  @IsString()
  refresh?: string;
}
