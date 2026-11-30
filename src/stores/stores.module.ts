import { Module, forwardRef } from '@nestjs/common';
import { StoresController } from './stores.controller';
import { StoresService } from './stores.service';
import { PrismaModule } from '../prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { OrdersModule } from '../orders/orders.module';

import { StoresRepository } from './stores.repository';

@Module({
  imports: [PrismaModule, MediaModule, forwardRef(() => OrdersModule)],
  controllers: [StoresController],
  providers: [StoresService, StoresRepository],
  exports: [StoresService, StoresRepository],
})
export class StoresModule {}
