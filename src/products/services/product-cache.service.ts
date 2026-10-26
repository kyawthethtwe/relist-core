import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cache } from 'cache-manager';
import { Product } from '../entities/product.entity';
import { ProductListResponse } from '../interfaces/product-filter.interface';

type SellerStatistics = Record<string, unknown>;

// A seller's public page and their own dashboard list different statuses,
// so they are cached under separate keys
export type SellerListingScope = 'public' | 'owner';

@Injectable()
export class ProductCacheService {
  private readonly logger = new Logger(ProductCacheService.name);

  // Every key carries the generation of its prefix (and of ALL_SCOPE).
  // Lists that can't be found by key, such as featured and category pages,
  // are invalidated by bumping the generation: their old entries
  // become unreachable and the bounded store ages them out. This replaces a
  // registry of every key ever written, which only grew. It holds one entry
  // per prefix. Generations live in this process, like the in-memory store;
  // a shared Redis store would need them stored next to the data.
  private readonly generations = new Map<string, number>();
  private static readonly ALL_SCOPE = 'all';

  // Cache TTL in milliseconds (cache-manager v6 expects ms)
  private readonly CACHE_TTL = {
    FEATURED_PRODUCTS: 5 * 60 * 1000,
    PRODUCT_DETAILS: 10 * 60 * 1000,
    CATEGORY_PRODUCTS: 4 * 60 * 1000,
    SELLER_PRODUCTS: 2 * 60 * 1000,
    STATISTICS: 10 * 60 * 1000,
  };

  // Cache key prefixes
  private readonly CACHE_KEYS = {
    FEATURED: 'products:featured',
    PRODUCT: 'product',
    CATEGORY: 'category',
    SELLER: 'seller',
    STATS: 'stats',
  };

  constructor(@Inject(CACHE_MANAGER) private cacheManager: Cache) {}

  /**
   * Cache featured products
   */
  async cacheFeaturedProducts(
    products: Product[],
    limit: number,
  ): Promise<void> {
    const key = this.buildKey(this.CACHE_KEYS.FEATURED, limit);
    await this.cacheManager.set(
      key,
      products,
      this.CACHE_TTL.FEATURED_PRODUCTS,
    );
    this.logger.debug(`Cached featured products: ${key}`);
  }

  /**
   * Get cached featured products
   */
  async getCachedFeaturedProducts(limit: number): Promise<Product[] | null> {
    const key = this.buildKey(this.CACHE_KEYS.FEATURED, limit);
    const cached = await this.cacheManager.get<Product[]>(key);
    if (cached) {
      this.logger.debug(`Cache hit for featured products: ${key}`);
    }
    return cached || null;
  }

  /**
   * Cache product details
   */
  async cacheProduct(product: Product): Promise<void> {
    const key = this.buildKey(this.CACHE_KEYS.PRODUCT, product.id);
    await this.cacheManager.set(key, product, this.CACHE_TTL.PRODUCT_DETAILS);
    this.logger.debug(`Cached product: ${key}`);
  }

  /**
   * Get cached product details
   */
  async getCachedProduct(productId: string): Promise<Product | null> {
    const key = this.buildKey(this.CACHE_KEYS.PRODUCT, productId);
    const cached = await this.cacheManager.get<Product>(key);
    if (cached) {
      this.logger.debug(`Cache hit for product: ${key}`);
    }
    return cached || null;
  }

  /**
   * Cache category products
   */
  async cacheCategoryProducts(
    categoryId: string,
    products: ProductListResponse,
    page: number = 1,
    limit: number = 20,
  ): Promise<void> {
    const key = this.buildKey(
      this.CACHE_KEYS.CATEGORY,
      categoryId,
      page,
      limit,
    );
    await this.cacheManager.set(
      key,
      products,
      this.CACHE_TTL.CATEGORY_PRODUCTS,
    );
    this.logger.debug(`Cached category products: ${key}`);
  }

  /**
   * Get cached category products
   */
  async getCachedCategoryProducts(
    categoryId: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<ProductListResponse | null> {
    const key = this.buildKey(
      this.CACHE_KEYS.CATEGORY,
      categoryId,
      page,
      limit,
    );
    const cached = await this.cacheManager.get<ProductListResponse>(key);
    if (cached) {
      this.logger.debug(`Cache hit for category products: ${key}`);
    }
    return cached || null;
  }

  /**
   * Cache seller products
   */
  async cacheSellerProducts(
    sellerId: string,
    products: Product[],
    scope: SellerListingScope = 'public',
  ): Promise<void> {
    const key = this.sellerKey(sellerId, scope);
    await this.cacheManager.set(key, products, this.CACHE_TTL.SELLER_PRODUCTS);
    this.logger.debug(`Cached seller products: ${key}`);
  }

  /**
   * Get cached seller products
   */
  async getCachedSellerProducts(
    sellerId: string,
    scope: SellerListingScope = 'public',
  ): Promise<Product[] | null> {
    const key = this.sellerKey(sellerId, scope);
    const cached = await this.cacheManager.get<Product[]>(key);
    if (cached) {
      this.logger.debug(`Cache hit for seller products: ${key}`);
    }
    return cached || null;
  }

  /**
   * Cache seller statistics
   */
  async cacheSellerStatistics(
    sellerId: string,
    stats: SellerStatistics,
  ): Promise<void> {
    const key = this.buildKey(this.CACHE_KEYS.STATS, 'seller', sellerId);
    await this.cacheManager.set(key, stats, this.CACHE_TTL.STATISTICS);
    this.logger.debug(`Cached seller statistics: ${key}`);
  }

  /**
   * Get cached seller statistics
   */
  async getCachedSellerStatistics(
    sellerId: string,
  ): Promise<SellerStatistics | null> {
    const key = this.buildKey(this.CACHE_KEYS.STATS, 'seller', sellerId);
    const cached = await this.cacheManager.get<SellerStatistics>(key);
    if (cached) {
      this.logger.debug(`Cache hit for seller statistics: ${key}`);
    }
    return cached || null;
  }

  /**
   * Invalidate cache when product is updated
   */
  async invalidateProductCache(
    productId: string,
    sellerId?: string,
    categoryId?: string,
  ): Promise<void> {
    // Any change can move a listing into or out of the featured list
    this.bumpGeneration(this.CACHE_KEYS.FEATURED);
    if (categoryId) {
      // Category pages share one generation: an edit can move a listing to
      // another category, and only the old one is passed in
      this.bumpGeneration(this.CACHE_KEYS.CATEGORY);
    }

    const keysToDelete = [this.buildKey(this.CACHE_KEYS.PRODUCT, productId)];
    if (sellerId) {
      keysToDelete.push(
        this.sellerKey(sellerId, 'public'),
        this.sellerKey(sellerId, 'owner'),
        this.buildKey(this.CACHE_KEYS.STATS, 'seller', sellerId),
      );
    }

    for (const key of keysToDelete) {
      try {
        await this.cacheManager.del(key);
      } catch (error) {
        this.logger.warn(`Failed to delete cache key ${key}:`, error);
      }
    }

    this.logger.debug(`Invalidated cache for product: ${productId}`);
  }

  /**
   * Invalidate all product-related cache
   */
  invalidateAllProductCache(): Promise<void> {
    // Every key includes the ALL_SCOPE generation, so this orphans them all
    // without touching other modules' entries in a shared store
    this.bumpGeneration(ProductCacheService.ALL_SCOPE);
    this.logger.log('Invalidated all product cache');
    return Promise.resolve();
  }

  /**
   * Get cache statistics
   */
  getCacheStatistics(): Promise<{
    hitRate: string;
    missRate: string;
    keyCount: number;
    memoryUsage: string;
    timestamp: Date;
  } | null> {
    try {
      // This would depend on the cache implementation
      // For Redis, you could use Redis commands
      // For in-memory cache, you might need to implement tracking

      return Promise.resolve({
        hitRate: 'N/A', // Would need to implement hit rate tracking
        missRate: 'N/A',
        keyCount: this.countStoredKeys(),
        memoryUsage: 'N/A',
        timestamp: new Date(),
      });
    } catch (error) {
      this.logger.error('Failed to get cache statistics:', error);
      return Promise.resolve(null);
    }
  }

  /**
   * Warm up cache with popular data
   */
  warmUpCache(): Promise<void> {
    try {
      this.logger.log('Starting cache warm-up...');

      // This would typically be called with actual data from the service
      // For now, we'll just log the intention

      this.logger.log('Cache warm-up completed');
      return Promise.resolve();
    } catch (error) {
      this.logger.error('Cache warm-up failed:', error);
      return Promise.resolve();
    }
  }

  private sellerKey(sellerId: string, scope: SellerListingScope): string {
    return scope === 'owner'
      ? this.buildKey(this.CACHE_KEYS.SELLER, sellerId, 'own')
      : this.buildKey(this.CACHE_KEYS.SELLER, sellerId);
  }

  private buildKey(prefix: string, ...parts: Array<string | number>): string {
    const generation = `g${this.generation(ProductCacheService.ALL_SCOPE)}.${this.generation(prefix)}`;
    return [prefix, generation, ...parts].join(':');
  }

  private generation(scope: string): number {
    return this.generations.get(scope) ?? 0;
  }

  private bumpGeneration(scope: string): void {
    this.generations.set(scope, this.generation(scope) + 1);
  }

  // Entries in the underlying store, orphaned generations included until
  // they are evicted
  private countStoredKeys(): number {
    const store: unknown = this.cacheManager.stores?.[0]?.store;
    return store instanceof Map ? store.size : 0;
  }
}
