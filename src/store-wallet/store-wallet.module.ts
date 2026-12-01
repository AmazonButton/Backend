import { Module, forwardRef } from '@nestjs/common';
import { StoreWalletService } from './store-wallet.service';
import { StoreWalletRepository } from './store-wallet.repository';
import { StoreWalletController } from './store-wallet.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentsModule } from '../payments/payments.module';
import { BillingChargesModule } from '../billing-charges/billing-charges.module';

@Module({
  imports: [PrismaModule, forwardRef(() => PaymentsModule), forwardRef(() => BillingChargesModule)],
  controllers: [StoreWalletController],
  providers: [StoreWalletService, StoreWalletRepository],
  exports: [StoreWalletService, StoreWalletRepository],
})
export class StoreWalletModule {}
