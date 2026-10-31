import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  // Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  EntityManager,
  In,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { CategoryService } from '../category/category.service';
import { ImagesService } from '../images/images.service';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductQueryDto } from './dto/product-query.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { User, UserRole } from '../users/entities/user/user.entity';
import {
  Product,
  ProductCondition,
  ProductStatus,
} from './entities/product.entity';
import { TransactionItem } from '../transaction/entities/transaction-item.entity';
import { UserFavorite } from './entities/user-favorite.entity';
import {
  FavoriteResult,
  ProductFacetFilters,
  ProductFacets,
  ProductFilterOptions,
  ProductListResponse,
  ProductViewer,
  ProductWithImages,
} from './interfaces/product-filter.interface';
import {
  ProductCacheService,
  SellerListingScope,
} from './services/product-cache.service';

// Listings anyone can open or see on a seller's page. Reserved and sold ones
// stay reachable so shared links and order history keep working; hidden
// listings exist only for their seller and admins.
const PUBLIC_PRODUCT_STATUSES: readonly ProductStatus[] = [
  ProductStatus.ACTIVE,
  ProductStatus.RESERVED,
  ProductStatus.SOLD,
];

// The filter panel's quick price ranges, in baht. Both ends are inclusive, like
// minPrice and maxPrice, so a range maps straight onto those two filters.
const PRICE_RANGES: readonly { min?: number; max?: number }[] = [
  { max: 1000 },
  { min: 1000, max: 5000 },
  { min: 5000, max: 20000 },
  { min: 20000 },
];

@Injectable()
export class ProductsService {
  // private readonly logger = new Logger(ProductsService.name);
  constructor(
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(UserFavorite)
    private readonly userFavoriteRepository: Repository<UserFavorite>,
    @InjectRepository(TransactionItem)
    private readonly transactionItemRepository: Repository<TransactionItem>,
    private readonly cacheService: ProductCacheService,
    private readonly imageService: ImagesService,
    private readonly categoryService: CategoryService,
  ) {}
  // Product payloads are publicly readable, so the joined seller must not
  // expose contact details (email, phone, address, Stripe id)
  private toPublicSeller(seller?: User): User | undefined {
    if (!seller) return seller;
    return {
      id: seller.id,
      name: seller.name,
      avatarUrl: seller.avatarUrl,
    } as User;
  }

  private sanitizeSellers<T extends { seller?: User }>(products: T[]): T[] {
    return products.map((product) => ({
      ...product,
      seller: this.toPublicSeller(product.seller),
    }));
  }

  private isOwnerOrAdmin(
    product: Pick<Product, 'sellerId'>,
    viewer?: ProductViewer,
  ): boolean {
    return (
      !!viewer &&
      (viewer.id === product.sellerId || viewer.role === UserRole.ADMIN)
    );
  }

  private canView(
    product: Pick<Product, 'sellerId' | 'status'>,
    viewer?: ProductViewer,
  ): boolean {
    return (
      PUBLIC_PRODUCT_STATUSES.includes(product.status) ||
      this.isOwnerOrAdmin(product, viewer)
    );
  }

  // Create a new product
  async create(
    createProductDto: CreateProductDto,
    sellerId: string,
    files?: Express.Multer.File[],
  ): Promise<Product> {
    // Check if seller exists
    if (!sellerId) {
      throw new BadRequestException('Seller ID is required');
    }
    // Validate category ID
    if (createProductDto.categoryId) {
      const category = await this.categoryService.findOne(
        createProductDto.categoryId,
      );
      if (!category) {
        throw new NotFoundException(
          `Category with ID ${createProductDto.categoryId} not found`,
        );
      }
    }

    // Create product entity
    const product = this.productRepository.create({
      ...createProductDto,
      sellerId,
    });

    // Save product to database
    const savedProduct = await this.productRepository.save(product);

    // Handle image uploads if files are provided
    if (files && files.length > 0) {
      try {
        await this.imageService.addProductImages(savedProduct.id, files);
        console.log(
          `Uploaded ${files.length} images for product ${savedProduct.id}`,
        );
      } catch (error) {
        console.error('Error uploading images:', error);
        // Swallowing this published a listing with no photos and told the
        // seller it worked. Take it back down so they can publish again.
        await this.productRepository.delete(savedProduct.id);
        throw new BadRequestException('Failed to upload product images');
      }
    }

    // Invalidate relevant caches
    await this.cacheService.invalidateProductCache(
      savedProduct.id,
      sellerId,
      createProductDto.categoryId,
    );

    return savedProduct;
  }

  // The filters a list and its facets share. `category` must be joined.
  private applyFilters(
    query: SelectQueryBuilder<Product>,
    {
      search,
      categoryId,
      categorySlug,
      condition,
      minPrice,
      maxPrice,
      location,
      sellerId,
    }: ProductFilterOptions,
  ): SelectQueryBuilder<Product> {
    if (search?.trim()) {
      const searchPattern = `%${search.trim()}%`;

      query.andWhere(
        new Brackets((qb) => {
          qb.where('product.title ILIKE :searchPattern', {
            searchPattern,
          })
            .orWhere('product.description ILIKE :searchPattern', {
              searchPattern,
            })
            .orWhere('product.brand ILIKE :searchPattern', { searchPattern })
            .orWhere('category.name ILIKE :searchPattern', { searchPattern });
        }),
      );
    }
    if (categoryId) {
      query.andWhere('product.categoryId = :categoryId', { categoryId });
    }
    if (categorySlug?.length) {
      query.andWhere('category.slug IN (:...categorySlug)', { categorySlug });
    }
    if (condition?.length) {
      query.andWhere('product.condition IN (:...condition)', { condition });
    }
    if (sellerId) {
      query.andWhere('product.sellerId = :sellerId', { sellerId });
    }
    if (location) {
      query.andWhere('product.location ILIKE :location', {
        location: `%${location}%`,
      });
    }
    if (minPrice !== undefined) {
      query.andWhere('product.price >= :minPrice', { minPrice });
    }
    if (maxPrice !== undefined) {
      query.andWhere('product.price <= :maxPrice', { maxPrice });
    }
    return query;
  }

  // Find all products with filtering and pagination
  async findAll(options?: ProductFilterOptions): Promise<ProductListResponse> {
    const {
      page = 1,
      limit = 20,
      search,
      status = ProductStatus.ACTIVE,
      sortBy = 'createdAt',
      sortOrder = 'DESC',
      includeImages = true,
      favorited,
      userId,
    } = options || {};

    const skip = (page - 1) * limit;
    const query = this.productRepository
      .createQueryBuilder('product')
      // Only what a card shows of the seller, not their whole row
      .leftJoin('product.seller', 'seller')
      .addSelect(['seller.id', 'seller.name', 'seller.avatarUrl'])
      .leftJoinAndSelect('product.category', 'category')
      .where('product.status = :status', { status })
      .andWhere('product.quantity > 0');

    this.applyFilters(query, options ?? {});

    if (search?.trim() && sortBy === 'relevance') {
      // :searchPattern comes from the search filter
      query.addSelect(
        `
        CASE
          WHEN product.title ILIKE :titlePrefix THEN 4
          WHEN category.name ILIKE :titlePrefix THEN 3
          WHEN product.brand ILIKE :titlePrefix THEN 2
          WHEN product.description ILIKE :searchPattern THEN 1
          ELSE 0
        END
      `,
        'relevance_score',
      );
      query.setParameter('titlePrefix', `${search.trim()}%`);
    }

    // Handle favorites filtering
    if (favorited && userId) {
      query.innerJoin(
        'product.favoritedBy',
        'favorite',
        'favorite.userId = :userId',
        { userId },
      );
    }

    // Apply sorting and pagination
    if (sortBy === 'relevance' && search) {
      query.orderBy('relevance_score', 'DESC');
      query.addOrderBy('product.createdAt', 'DESC');
    } else {
      const effectiveSortBy = sortBy === 'relevance' ? 'createdAt' : sortBy;
      query.orderBy(`product.${effectiveSortBy}`, sortOrder);
    }

    query.skip(skip).take(limit);

    const [rawProducts, total] = await query.getManyAndCount();
    const products = this.sanitizeSellers(rawProducts);

    // A card shows one photo, so a list carries only each cover
    let productsWithImages: ProductWithImages[] = products;
    if (includeImages && products.length) {
      productsWithImages = await this.withCovers(products);
    }
    // Decorate with favorite status if userId is provided
    if (userId && !favorited) {
      productsWithImages = await this.decorateWithFavoriteStatus(
        productsWithImages,
        userId,
      );
    }

    return {
      products: productsWithImages,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  // The numbers behind the filter panel. Each group ignores its own filter, so
  // ticking Fashion doesn't zero the other categories and the price bounds
  // stay the real ones while a price is set.
  async getFacets(filters: ProductFacetFilters): Promise<ProductFacets> {
    const [price, categories, conditions] = await Promise.all([
      this.getPriceFacet({
        ...filters,
        minPrice: undefined,
        maxPrice: undefined,
      }),
      this.getCategoryFacet({ ...filters, categorySlug: undefined }),
      this.getConditionFacet({ ...filters, condition: undefined }),
    ]);

    return { price, categories, conditions };
  }

  private buyableListings(filters: ProductFacetFilters) {
    const query = this.productRepository
      .createQueryBuilder('product')
      .leftJoin('product.category', 'category')
      .where('product.status = :status', { status: ProductStatus.ACTIVE })
      .andWhere('product.quantity > 0');
    return this.applyFilters(query, filters);
  }

  private async getPriceFacet(
    filters: ProductFacetFilters,
  ): Promise<ProductFacets['price']> {
    const query = this.buyableListings(filters)
      .select('MIN(product.price)', 'min')
      .addSelect('MAX(product.price)', 'max');

    PRICE_RANGES.forEach(({ min, max }, index) => {
      const inRange = [
        min !== undefined && `product.price >= ${min}`,
        max !== undefined && `product.price <= ${max}`,
      ]
        .filter(Boolean)
        .join(' AND ');
      query.addSelect(`COUNT(*) FILTER (WHERE ${inRange})`, `range${index}`);
    });

    const row = await query.getRawOne<Record<string, string | null>>();

    return {
      min: row?.min ? Number(row.min) : null,
      max: row?.max ? Number(row.max) : null,
      ranges: PRICE_RANGES.map((range, index) => ({
        ...range,
        count: Number(row?.[`range${index}`] ?? 0),
      })),
    };
  }

  private async getCategoryFacet(
    filters: ProductFacetFilters,
  ): Promise<ProductFacets['categories']> {
    const rows = await this.buyableListings(filters)
      .select('category.slug', 'slug')
      .addSelect('COUNT(*)', 'count')
      .groupBy('category.slug')
      .getRawMany<{ slug: string; count: string }>();

    return rows.map(({ slug, count }) => ({ slug, count: Number(count) }));
  }

  private async getConditionFacet(
    filters: ProductFacetFilters,
  ): Promise<ProductFacets['conditions']> {
    const rows = await this.buyableListings(filters)
      .select('product.condition', 'value')
      .addSelect('COUNT(*)', 'count')
      .groupBy('product.condition')
      .getRawMany<{ value: ProductCondition; count: string }>();

    return rows.map(({ value, count }) => ({ value, count: Number(count) }));
  }

  // GET /products/:id, for anyone. Always read from the database so the
  // visibility check sees the current status. viewer is the signed-in user,
  // if any.
  async findOne(
    id: string,
    viewer?: ProductViewer,
  ): Promise<ProductWithImages> {
    const product = await this.productRepository.findOne({
      where: { id },
      relations: ['seller', 'category'],
    });

    // A listing the viewer may not see gets the same 404 as a missing one,
    // so hidden listings can't be probed by id
    if (!product || !this.canView(product, viewer)) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }

    // Get product images
    const images = await this.imageService.findByProduct(id);
    const productWithImages: ProductWithImages = {
      ...product,
      seller: this.toPublicSeller(product.seller) as Product['seller'],
      images,
    };

    // The seller's own visits (their edit page loads the listing through
    // here) are not views. Counting one must not touch the caches: it used
    // to flush the featured, search, seller and category caches on every
    // page view.
    if (viewer?.id !== product.sellerId) {
      await this.productRepository.increment({ id }, 'viewCount', 1);
      productWithImages.viewCount += 1;
    }

    if (viewer) {
      productWithImages.isFavorited = await this.userFavoriteRepository.exists({
        where: { userId: viewer.id, productId: id },
      });
    }

    return productWithImages;
  }

  // GET /products/my-products/:id, for the seller's edit page: any status, no
  // view count. The route is authenticated, so an expired access token gets
  // a 401 and the frontend refreshes it; through the public GET /products/:id
  // an expired token reads as anonymous and a hidden listing as a 404.
  async findOwn(id: string, viewer: ProductViewer): Promise<ProductWithImages> {
    const product = await this.productRepository.findOne({
      where: { id },
      relations: ['seller', 'category'],
    });

    // Someone else's listing gets the same 404 as a missing one
    if (!product || !this.isOwnerOrAdmin(product, viewer)) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }

    const images = await this.imageService.findByProduct(id);
    return {
      ...product,
      seller: this.toPublicSeller(product.seller) as Product['seller'],
      images,
    };
  }

  // Loads a listing for update, remove and markAsSold, which do their own
  // ownership checks: no visibility rule or view count, served from the
  // product cache
  async findById(id: string): Promise<ProductWithImages> {
    const cachedProduct = await this.cacheService.getCachedProduct(id);
    if (cachedProduct) {
      return cachedProduct;
    }

    const product = await this.productRepository.findOne({
      where: { id },
      relations: ['seller', 'category'],
    });

    if (!product) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }

    const images = await this.imageService.findByProduct(id);
    const productWithImages: ProductWithImages = {
      ...product,
      seller: this.toPublicSeller(product.seller) as Product['seller'],
      images,
    };

    // Cache the product with its images, matching what we return
    await this.cacheService.cacheProduct(productWithImages);

    return productWithImages;
  }

  // PUT /products/:id/favorite. Idempotent, so a double click or a second
  // tab is harmless: the insert skips an existing (userId, productId) row
  // instead of failing on the unique index, and favoriteCount only moves
  // when a row was really added.
  async addFavorite(
    userId: string,
    productId: string,
  ): Promise<FavoriteResult> {
    const product = await this.productRepository.findOne({
      where: { id: productId },
      select: ['id', 'sellerId', 'status'],
    });

    if (!product || !this.canView(product, { id: userId })) {
      throw new NotFoundException(`Product with ID ${productId} not found`);
    }

    // A seller's save would only inflate the count buyers see. Removing one
    // stays allowed, so an old save never gets stuck on a wishlist.
    if (product.sellerId === userId) {
      throw new BadRequestException("You can't save your own listing");
    }

    // One transaction, so the row and the counter never disagree
    const { added, favoriteCount } =
      await this.productRepository.manager.transaction(async (manager) => {
        const insert = await manager
          .createQueryBuilder()
          .insert()
          .into(UserFavorite)
          .values({ userId, productId })
          .orIgnore()
          .execute();
        // ON CONFLICT DO NOTHING returns no row when the favourite existed
        const added = (insert.raw as unknown[]).length > 0;
        return {
          added,
          favoriteCount: added
            ? await this.adjustFavoriteCount(manager, [productId], 1)
            : await this.readFavoriteCount(manager, productId),
        };
      });

    return {
      isFavorited: true,
      favoriteCount,
      message: added ? 'Added to favorites' : 'Already in favorites',
    };
  }

  // DELETE /products/:id/favorite. Idempotent, and allowed even once the
  // listing is unavailable or hidden, so nobody is stuck with a favourite
  // they can't remove.
  async removeFavorite(
    userId: string,
    productId: string,
  ): Promise<FavoriteResult> {
    const product = await this.productRepository.findOne({
      where: { id: productId },
      select: ['id', 'sellerId', 'status'],
    });

    if (!product) {
      throw new NotFoundException(`Product with ID ${productId} not found`);
    }

    const { removed, favoriteCount } =
      await this.productRepository.manager.transaction(async (manager) => {
        const result = await manager.delete(UserFavorite, {
          userId,
          productId,
        });
        const removed = !!result.affected;
        return {
          removed,
          favoriteCount: removed
            ? await this.adjustFavoriteCount(manager, [productId], -1)
            : await this.readFavoriteCount(manager, productId),
        };
      });

    // Nothing was removed: only someone who may see the listing learns that
    // it exists
    if (!removed && !this.canView(product, { id: userId })) {
      throw new NotFoundException(`Product with ID ${productId} not found`);
    }

    return {
      isFavorited: false,
      favoriteCount,
      message: removed ? 'Removed from favorites' : 'Not in favorites',
    };
  }

  // PATCH /products/:id/favorite, kept for existing clients. PUT and DELETE
  // say what the client wants, so retries and double clicks can't flip it
  // back.
  async toggleFavorite(
    userId: string,
    productId: string,
  ): Promise<FavoriteResult> {
    const isFavorited = await this.userFavoriteRepository.exists({
      where: { userId, productId },
    });

    return isFavorited
      ? this.removeFavorite(userId, productId)
      : this.addFavorite(userId, productId);
  }

  // Read after a no-op insert or delete. Those wait for a concurrent request
  // that touched the same row to commit, so this sees that request's count
  // rather than one read before it.
  private async readFavoriteCount(
    manager: EntityManager,
    productId: string,
  ): Promise<number> {
    const product = await manager.findOne(Product, {
      where: { id: productId },
      select: ['id', 'favoriteCount'],
    });
    return product?.favoriteCount ?? 0;
  }

  // Moves favoriteCount by delta on each product and returns the first one's
  // new count. Callers only call it for rows they really inserted or
  // deleted, which keeps the counter equal to the number of favourites.
  private async adjustFavoriteCount(
    manager: EntityManager,
    productIds: string[],
    delta: 1 | -1,
  ): Promise<number> {
    const result = await manager
      .createQueryBuilder()
      .update(Product)
      .set({
        favoriteCount: () => `GREATEST("favoriteCount" + (${delta}), 0)`,
      })
      .where({ id: In(productIds) })
      .returning(['favoriteCount'])
      .execute();
    const rows = result.raw as Array<{ favoriteCount: number }>;
    return rows[0]?.favoriteCount ?? 0;
  }

  // get user favorites
  async getUserFavorites(
    userId: string,
    queryDto: ProductQueryDto,
  ): Promise<{
    products: Product[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    const result = await this.findAll({
      ...queryDto,
      favorited: true,
      userId,
    });

    return {
      products: result.products,
      total: result.total,
      page: result.page,
      totalPages: result.totalPages,
    };
  }

  async getFavoriteCount(userId: string): Promise<number> {
    return this.userFavoriteRepository.count({
      where: { userId },
    });
  }

  async clearAllFavorites(
    userId: string,
  ): Promise<{ message: string; count: number }> {
    // RETURNING names exactly the rows this delete removed, so each of those
    // products loses one favourite. This used to leave favoriteCount
    // untouched.
    const productIds = await this.productRepository.manager.transaction(
      async (manager) => {
        const result = await manager
          .createQueryBuilder()
          .delete()
          .from(UserFavorite)
          .where({ userId })
          .returning(['productId'])
          .execute();
        const ids = (result.raw as Array<{ productId: string }>).map(
          (row) => row.productId,
        );
        if (ids.length > 0) {
          await this.adjustFavoriteCount(manager, ids, -1);
        }
        return ids;
      },
    );

    return {
      message: 'All favorites cleared',
      count: productIds.length,
    };
  }

  private async decorateWithFavoriteStatus(
    products: Product[],
    userId: string,
  ): Promise<Product[]> {
    if (!products.length || !userId) return products;

    const productIds = products.map((p) => p.id);
    const favorites = await this.userFavoriteRepository.find({
      where: {
        userId,
        productId: In(productIds),
      },
      select: ['productId'],
    });
    const favoritSet = new Set(favorites.map((f) => f.productId));

    return products.map((product) => ({
      ...product,
      isFavorited: favoritSet.has(product.id),
    }));
  }
  // Update product with seller authorization
  async update(
    id: string,
    updateProductDto: UpdateProductDto,
    userId: string,
    isAdmin: boolean = false,
    files?: Express.Multer.File[],
  ): Promise<Product> {
    const product = await this.findById(id);

    // Check if user is authorized to update
    if (!isAdmin && product.sellerId !== userId) {
      throw new ForbiddenException('You can only update your own products');
    }

    // Prevent certain status changes
    if (updateProductDto.status && !isAdmin) {
      const allowedStatuses = [ProductStatus.ACTIVE, ProductStatus.HIDDEN];
      if (!allowedStatuses.includes(updateProductDto.status)) {
        throw new BadRequestException(
          'You can only set status to ACTIVE or HIDDEN',
        );
      }
    }

    const { removeImageIds, ...productFields } = updateProductDto;

    // Uploaded files join the gallery, and removeImageIds names the photos
    // the seller deleted. Replacing the whole gallery on every upload meant
    // adding one photo destroyed all the others.
    if (files?.length || removeImageIds?.length) {
      await this.updateProductImages(id, files ?? [], removeImageIds ?? []);
    }

    // A photos-only edit has no columns to write, and TypeORM rejects an
    // empty update
    if (Object.keys(productFields).length > 0) {
      await this.productRepository.update(id, productFields);
    }

    // Invalidate relevant caches
    await this.cacheService.invalidateProductCache(
      id,
      product.sellerId,
      product.categoryId,
    );

    return this.findById(id);
  }

  // Adds uploaded files to a listing's gallery and deletes the photos named
  // in removeImageIds, keeping exactly one main photo
  private async updateProductImages(
    productId: string,
    files: Express.Multer.File[],
    removeImageIds: string[],
  ): Promise<void> {
    const currentImages = await this.imageService.findByProduct(productId);
    const currentIds = new Set(currentImages.map((image) => image.id));
    const toRemove = [...new Set(removeImageIds)];
    if (toRemove.some((imageId) => !currentIds.has(imageId))) {
      throw new BadRequestException(
        'Some of the images to remove do not belong to this product',
      );
    }

    // Upload first, so a failed upload never leaves the listing with fewer
    // photos than it had
    if (files.length > 0) {
      try {
        await this.imageService.addProductImages(productId, files);
      } catch (error) {
        console.error('Error adding images:', error);
        throw new BadRequestException('Failed to update product images');
      }
    }

    if (!toRemove.length) return;

    // The new photos are in place; deleting the removed ones is best-effort
    for (const imageId of toRemove) {
      try {
        await this.imageService.remove(imageId);
      } catch (error) {
        console.error(`Failed to remove image ${imageId}:`, error);
      }
    }

    // Deleting the main photo leaves none, so promote the first remaining
    // one (findByProduct orders by isMain, then order)
    const remaining = await this.imageService.findByProduct(productId);
    if (remaining.length > 0 && !remaining.some((image) => image.isMain)) {
      try {
        await this.imageService.setCover(remaining[0].id);
      } catch (error) {
        console.error('Failed to set main image:', error);
      }
    }
  }

  // delete product
  async remove(
    id: string,
    userId: string,
    isAdmin: boolean = false,
  ): Promise<void> {
    const product = await this.findById(id);

    // Check authorization
    if (!isAdmin && product.sellerId !== userId) {
      throw new ForbiddenException('You can only delete your own products');
    }

    // Order history has to keep pointing at what was actually bought, and the
    // transaction_item FK is ON DELETE NO ACTION, so this delete cannot
    // succeed once the product has been ordered.
    //
    // This check must come before the images are touched: the database used
    // to reject the delete *after* the images were already destroyed
    // in Cloudinary, leaving the seller with a 500, an intact product and no
    // images to restore.
    const orderedCount = await this.transactionItemRepository.count({
      where: { productId: id },
    });
    if (orderedCount > 0) {
      throw new ConflictException(
        'This product has already been ordered and cannot be deleted. ' +
          'Set its status to hidden to remove it from the marketplace.',
      );
    }

    // Delete all associated images from Cloudinary and database
    await this.imageService.removeByProduct(id);

    // Delete the product from database
    await this.productRepository.delete(id);

    // Invalidate relevant caches
    await this.cacheService.invalidateProductCache(
      id,
      product.sellerId,
      product.categoryId,
    );
  }

  // Additional utility methods for marketplace features
  async markAsSold(id: string, sellerId: string): Promise<Product> {
    const product = await this.findById(id);

    if (product.sellerId !== sellerId) {
      throw new ForbiddenException(
        'You can only mark your own products as sold',
      );
    }

    await this.productRepository.update(id, { status: ProductStatus.SOLD });
    // Without this the cached copy kept the old status, and so did the
    // listing returned below
    await this.cacheService.invalidateProductCache(
      id,
      product.sellerId,
      product.categoryId,
    );
    return this.findById(id);
  }

  async getFeaturedProducts(limit: number = 10): Promise<Product[]> {
    // Try to get from cache first
    const cachedProducts =
      await this.cacheService.getCachedFeaturedProducts(limit);
    if (cachedProducts) {
      return cachedProducts;
    }

    const products = this.sanitizeSellers(
      await this.productRepository.find({
        where: { status: ProductStatus.ACTIVE },
        order: { viewCount: 'DESC', createdAt: 'DESC' },
        take: limit,
        relations: ['seller', 'category'],
      }),
    );

    // Cache the results
    await this.cacheService.cacheFeaturedProducts(products, limit);

    return products;
  }

  // GET /products/seller/:sellerId: what anyone may see of a seller
  async getSellerProducts(sellerId: string): Promise<ProductWithImages[]> {
    return this.loadSellerProducts(sellerId, 'public');
  }

  // GET /products/my-products: the seller's own listings in every status
  async getMyProducts(sellerId: string): Promise<ProductWithImages[]> {
    return this.loadSellerProducts(sellerId, 'owner');
  }

  private async loadSellerProducts(
    sellerId: string,
    scope: SellerListingScope,
  ): Promise<ProductWithImages[]> {
    // Try to get from cache first
    const cachedProducts = await this.cacheService.getCachedSellerProducts(
      sellerId,
      scope,
    );
    if (cachedProducts) {
      return cachedProducts;
    }

    const products = await this.productRepository.find({
      where:
        scope === 'owner'
          ? { sellerId }
          : { sellerId, status: In([...PUBLIC_PRODUCT_STATUSES]) },
      relations: ['category'],
      order: { createdAt: 'DESC' },
    });

    const productsWithImages = await this.withCovers(products);
    // Cache the results
    await this.cacheService.cacheSellerProducts(
      sellerId,
      productsWithImages,
      scope,
    );

    return productsWithImages;
  }

  // Attaches each product's cover as its only image, in one query
  private async withCovers<T extends Product>(
    products: T[],
  ): Promise<Array<T & ProductWithImages>> {
    const covers = await this.imageService.findCoversByProducts(
      products.map((product) => product.id),
    );
    return products.map((product) => {
      const cover = covers.get(product.id);
      return { ...product, images: cover ? [cover] : [] };
    });
  }
}
