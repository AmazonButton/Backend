import { Module, forwardRef } from '@nestjs/common';
import { DevicesService } from './devices.service';
import { DevicesController } from './devices.controller';
import { DeviceTemplatesService } from './device-templates.service';
import { DeviceTemplatesController } from './device-templates.controller';
import { ProvisioningService } from './provisioning.service';
import { ProvisioningController } from './provisioning.controller';
import { DevicesRepository } from './devices.repository';
import { ProvisioningRepository } from './provisioning.repository';
import { OrdersModule } from '../orders/orders.module';
import { RentalsModule } from '../rentals/rentals.module';

@Module({
  imports: [OrdersModule, forwardRef(() => RentalsModule)],
  controllers: [
    DevicesController,
    DeviceTemplatesController,
    ProvisioningController,
  ],
  providers: [
    DevicesService,
    DevicesRepository,
    ProvisioningRepository,
    DeviceTemplatesService,
    ProvisioningService,
  ],
  exports: [
    DevicesService,
    DevicesRepository,
    ProvisioningRepository,
    DeviceTemplatesService,
    ProvisioningService,
  ],
})
export class DevicesModule {}
