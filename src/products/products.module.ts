import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Product } from './entities/product.entity';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { ProductCacheService } from './services/product-cache.service';
import { ProductIndexingService } from './services/product-indexing.service';
import { ImagesModule } from '../images/images.module';
import { CategoryModule } from '../category/category.module';
import { UserFavorite } from './entities/user-favorite.entity';
import { TransactionItem } from '../transaction/entities/transaction-item.entity';

@Module({
  imports: [
    // TransactionItem is read-only here: deleting a product has to check
    // whether it was ever ordered before removing anything.
    TypeOrmModule.forFeature([Product, UserFavorite, TransactionItem]),
    CacheModule.register({
      ttl: 5 * 60 * 1000, // 5 minutes default TTL (cache-manager v6 uses ms)
      max: 1000, // maximum number of items in cache
    }),
    ImagesModule,
    CategoryModule,
  ],
  controllers: [ProductsController],
  providers: [ProductsService, ProductCacheService, ProductIndexingService],
  exports: [ProductsService, ProductCacheService, ProductIndexingService],
})
export class ProductsModule {}
