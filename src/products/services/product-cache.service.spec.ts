import { CacheModule } from '@nestjs/cache-manager';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Cache, createCache } from 'cache-manager';
import { Keyv } from 'keyv';
import { Product } from '../entities/product.entity';
import { ProductCacheService } from './product-cache.service';
import { LruMemoryStore } from './lru-memory-store';

const product = (id: string) => ({ id }) as Product;

describe('ProductCacheService', () => {
  let store: LruMemoryStore;
  let cache: Cache;
  let service: ProductCacheService;

  beforeAll(() => {
    // Every cache write logs
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    // A real in-memory cache, wired like products.module
    store = new LruMemoryStore(100);
    cache = createCache({ stores: [new Keyv({ store })], ttl: 60_000 });
    service = new ProductCacheService(cache);
  });

  it('runs on the bounded store through CacheModule, as products.module registers it', async () => {
    const bounded = new LruMemoryStore(2);
    const moduleRef = await Test.createTestingModule({
      imports: [
        CacheModule.register({
          ttl: 60_000,
          stores: new Keyv({ store: bounded }),
        }),
      ],
      providers: [ProductCacheService],
    }).compile();
    const viaModule = moduleRef.get(ProductCacheService);

    await viaModule.cacheProduct(product('a'));
    await viaModule.cacheProduct(product('b'));
    await viaModule.cacheProduct(product('c'));

    expect(bounded.size).toBe(2);
    await expect(viaModule.getCachedProduct('c')).resolves.toEqual(
      product('c'),
    );
    await expect(viaModule.getCachedProduct('a')).resolves.toBeNull();
    await moduleRef.close();
  });

  it('invalidates featured lists of every limit', async () => {
    await service.cacheFeaturedProducts([product('a')], 5);
    await service.cacheFeaturedProducts([product('a')], 10);

    await service.invalidateProductCache('a');

    await expect(service.getCachedFeaturedProducts(5)).resolves.toBeNull();
    await expect(service.getCachedFeaturedProducts(10)).resolves.toBeNull();
  });

  it('drops the product and both of its seller lists', async () => {
    await service.cacheProduct(product('a'));
    await service.cacheSellerProducts('seller-1', [product('a')], 'public');
    await service.cacheSellerProducts('seller-1', [product('a')], 'owner');
    await service.cacheSellerProducts('seller-2', [product('b')], 'public');

    await service.invalidateProductCache('a', 'seller-1');

    await expect(service.getCachedProduct('a')).resolves.toBeNull();
    await expect(
      service.getCachedSellerProducts('seller-1', 'public'),
    ).resolves.toBeNull();
    await expect(
      service.getCachedSellerProducts('seller-1', 'owner'),
    ).resolves.toBeNull();
    // Other sellers keep their cache
    await expect(
      service.getCachedSellerProducts('seller-2', 'public'),
    ).resolves.toEqual([product('b')]);
  });

  it("keeps a seller's public page and own dashboard apart", async () => {
    await service.cacheSellerProducts('seller-1', [product('active')]);
    await service.cacheSellerProducts(
      'seller-1',
      [product('active'), product('hidden')],
      'owner',
    );

    await expect(service.getCachedSellerProducts('seller-1')).resolves.toEqual([
      product('active'),
    ]);
    await expect(
      service.getCachedSellerProducts('seller-1', 'owner'),
    ).resolves.toHaveLength(2);
  });

  it('orphans every product key on invalidateAllProductCache', async () => {
    await service.cacheProduct(product('a'));
    await service.cacheSellerProducts('seller-1', [product('a')]);

    await service.invalidateAllProductCache();

    await expect(service.getCachedProduct('a')).resolves.toBeNull();
    await expect(
      service.getCachedSellerProducts('seller-1'),
    ).resolves.toBeNull();
  });

  // The registry this replaces kept every key ever written; the store's own
  // bound is now the only thing that holds keys
  it('keeps nothing outside the bounded store', async () => {
    for (let i = 0; i < 150; i++) {
      await service.cacheFeaturedProducts([], i);
      await service.invalidateProductCache(`p-${i}`, `s-${i}`, 'category-1');
    }

    expect(store.size).toBeLessThanOrEqual(100);
    await expect(service.getCacheStatistics()).resolves.toEqual(
      expect.objectContaining({ keyCount: store.size }),
    );
  });
});
