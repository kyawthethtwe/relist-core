import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Keyv } from 'keyv';
import { Product } from './entities/product.entity';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { ProductCacheService } from './services/product-cache.service';
import { ProductIndexingService } from './services/product-indexing.service';
import { LruMemoryStore } from './services/lru-memory-store';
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
      // cache-manager v6 ignores `max`; without a bounded store this cache
      // grew without limit, so cap it at 1000 entries, least recently used
      // evicted first
      stores: new Keyv({ store: new LruMemoryStore(1000) }),
    }),
    ImagesModule,
    CategoryModule,
  ],
  controllers: [ProductsController],
  providers: [ProductsService, ProductCacheService, ProductIndexingService],
  exports: [ProductsService, ProductCacheService, ProductIndexingService],
})
export class ProductsModule {}
