import { Module, forwardRef } from '@nestjs/common';
import { TransactionService } from './transaction.service';
import { DeliverySimulationService } from './delivery-simulation.service';
import { TransactionController } from './transaction.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Transaction } from './entities/transaction.entity';
import { TransactionItem } from './entities/transaction-item.entity';
import { ProductsModule } from 'src/products/products.module';
import { Product } from '../products/entities/product.entity';
import { User } from '../users/entities/user/user.entity';
import { StripeModule } from 'src/stripe/stripe.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Transaction, TransactionItem, Product, User]),
    ProductsModule,
    forwardRef(() => StripeModule),
  ],
  controllers: [TransactionController],
  providers: [TransactionService, DeliverySimulationService],
  exports: [TransactionService],
})
export class TransactionModule {}
