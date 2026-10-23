import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  // Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Image, ImageType } from 'src/images/entities/image.entity';
import { Brackets, In, Repository } from 'typeorm';
import { CategoryService } from '../category/category.service';
import { ImagesService } from '../images/images.service';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductQueryDto } from './dto/product-query.dto';
import { ProductSearchDto } from './dto/product-search.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import { User } from '../users/entities/user/user.entity';
import { Product, ProductStatus } from './entities/product.entity';
import { TransactionItem } from '../transaction/entities/transaction-item.entity';
import { UserFavorite } from './entities/user-favorite.entity';
import {
  ProductFilterOptions,
  ProductListResponse,
  ProductWithImages,
} from './interfaces/product-filter.interface';
import { ProductCacheService } from './services/product-cache.service';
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
        await this.imageService.addMultipleImages(files, {
          type: ImageType.PRODUCT,
          entityId: savedProduct.id,
          entityType: 'product',
        });
        console.log(
          `Uploaded ${files.length} images for product ${savedProduct.id}`,
        );
      } catch (error) {
        console.error('Error uploading images:', error);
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

  // Find all products with filtering and pagination
  async findAll(options?: ProductFilterOptions): Promise<ProductListResponse> {
    const {
      page = 1,
      limit = 20,
      search,
      categoryId,
      categorySlug,
      condition,
      minPrice,
      maxPrice,
      location,
      sellerId,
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
      .leftJoinAndSelect('product.seller', 'seller')
      .leftJoinAndSelect('product.category', 'category')
      .where('product.status = :status', { status })
      .andWhere('product.quantity > 0');

    // Add filters
    if (search?.trim()) {
      const normalizedSearch = search.trim();
      const searchPattern = `%${normalizedSearch}%`;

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

      if (sortBy === 'relevance') {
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
        query.setParameter('titlePrefix', `${normalizedSearch}%`);
      }
    }
    if (categoryId) {
      query.andWhere('product.categoryId = :categoryId', { categoryId });
    }
    if (categorySlug) {
      query.andWhere('category.slug = :categorySlug', { categorySlug });
    }
    if (condition) {
      query.andWhere('product.condition = :condition', { condition });
    }
    if (sellerId) {
      query.andWhere('product.sellerId = :sellerId', { sellerId });
    }
    if (location) {
      query.andWhere('product.location ILIKE :location', {
        location: `%${location}%`,
      });
    }
    if (minPrice !== undefined || maxPrice !== undefined) {
      if (minPrice !== undefined) {
        query.andWhere('product.price >= :minPrice', { minPrice });
      }
      if (maxPrice !== undefined) {
        query.andWhere('product.price <= :maxPrice', { maxPrice });
      }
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

    // Optionally include images
    let productsWithImages: ProductWithImages[] = products;
    if (includeImages && products.length) {
      const productIds = products.map((product) => product.id);
      const imagesByProductId = await this.imageService.findByEntities(
        productIds,
        'product',
      );

      productsWithImages = products.map((product) => ({
        ...product,
        images: imagesByProductId.get(product.id) || [],
      }));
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

  // Find a single product by ID and increment view count
  async findOne(
    id: string,
    incrementView: boolean = true,
  ): Promise<ProductWithImages> {
    // Try to get from cache first (only if not incrementing view)
    if (!incrementView) {
      const cachedProduct = await this.cacheService.getCachedProduct(id);
      if (cachedProduct) {
        return cachedProduct;
      }
    }

    const product = await this.productRepository.findOne({
      where: { id },
      relations: ['seller', 'category'],
    });

    if (!product) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }

    // Get product images
    const images = await this.imageService.findByEntity(id, 'product');
    const productWithImages: ProductWithImages = {
      ...product,
      seller: this.toPublicSeller(product.seller) as Product['seller'],
      images,
    };

    // Increment view count if requested
    if (incrementView) {
      await this.productRepository.increment({ id }, 'viewCount', 1);
      productWithImages.viewCount += 1;

      // Invalidate cache since view count changed
      await this.cacheService.invalidateProductCache(
        id,
        product.sellerId,
        product.categoryId,
      );
    } else {
      // Cache the product (with images, matching what we return) when not
      // incrementing the view count
      await this.cacheService.cacheProduct(productWithImages);
    }

    return productWithImages;
  }

  // Toggle favorite
  async toggleFavorite(
    userId: string,
    productId: string,
  ): Promise<{
    isFavorited: boolean;
    favoriteCount: number;
    message: string;
  }> {
    // check the product exist
    const product = await this.productRepository.findOne({
      where: { id: productId },
      select: ['id', 'title', 'isAvailable'],
    });

    if (!product) {
      throw new NotFoundException(`Product with ID ${productId} not found`);
    }

    if (!product.isAvailable) {
      throw new BadRequestException(
        `Product with ID ${productId} is not available`,
      );
    }

    // check if already favorited
    const existingFavorite = await this.userFavoriteRepository.findOne({
      where: { userId, productId },
    });

    let isFavorited: boolean;
    let message: string;

    if (existingFavorite) {
      //remove from favorites
      await this.userFavoriteRepository.remove(existingFavorite);
      //update favorite count
      await this.productRepository.decrement(
        { id: productId },
        'favoriteCount',
        1,
      );
      isFavorited = false;
      message = 'Removed from favorites';
    } else {
      // add to favorites
      const favorite = this.userFavoriteRepository.create({
        userId,
        productId,
      });
      await this.userFavoriteRepository.save(favorite);
      // update favorite count
      await this.productRepository.increment(
        { id: productId },
        'favoriteCount',
        1,
      );
      isFavorited = true;
      message = 'Added to favorites';
    }

    // get updated favorite count
    const favoriteCount = await this.userFavoriteRepository.count({
      where: { productId },
    });

    return {
      isFavorited,
      favoriteCount,
      message,
    };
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
    const favorites = await this.userFavoriteRepository.find({
      where: { userId },
    });
    const count = favorites.length;
    await this.userFavoriteRepository.remove(favorites);

    return {
      message: 'All favorites cleared',
      count,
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
    const product = await this.findOne(id, false);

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

    return this.findOne(id, false);
  }

  // Adds uploaded files to a listing's gallery and deletes the photos named
  // in removeImageIds, keeping exactly one main photo
  private async updateProductImages(
    productId: string,
    files: Express.Multer.File[],
    removeImageIds: string[],
  ): Promise<void> {
    const currentImages = await this.imageService.findByEntity(
      productId,
      'product',
    );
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
        await this.imageService.addMultipleImages(files, {
          type: ImageType.PRODUCT,
          entityId: productId,
          entityType: 'product',
        });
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
    // one (findByEntity orders by isMain, then order)
    const remaining = await this.imageService.findByEntity(
      productId,
      'product',
    );
    if (remaining.length > 0 && !remaining.some((image) => image.isMain)) {
      try {
        await this.imageService.update(remaining[0].id, { isMain: true });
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
    const product = await this.findOne(id, false);

    // Check authorization
    if (!isAdmin && product.sellerId !== userId) {
      throw new ForbiddenException('You can only delete your own products');
    }

    // Order history has to keep pointing at what was actually bought, and the
    // transaction_item FK is ON DELETE NO ACTION, so this delete cannot
    // succeed once the product has been ordered.
    //
    // This check must come before the images are touched: the database used
    // to reject the delete *after* removeByEntity had already destroyed them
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
    await this.imageService.removeByEntity(id, 'product');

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
    const product = await this.findOne(id, false);

    if (product.sellerId !== sellerId) {
      throw new ForbiddenException(
        'You can only mark your own products as sold',
      );
    }

    await this.productRepository.update(id, { status: ProductStatus.SOLD });
    return this.findOne(id, false);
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

  async getSellerProducts(
    sellerId: string,
  ): Promise<Product[] | ProductWithImages[]> {
    // Try to get from cache first
    const cachedProducts =
      await this.cacheService.getCachedSellerProducts(sellerId);
    if (cachedProducts) {
      return cachedProducts;
    }

    const products = await this.productRepository.find({
      where: { sellerId },
      relations: ['category'],
      order: { createdAt: 'DESC' },
    });

    // Batch-fetch images to avoid one query per product
    const imagesByProductId = await this.imageService.findByEntities(
      products.map((product) => product.id),
      'product',
    );
    const productsWithImages: ProductWithImages[] = products.map((product) => ({
      ...product,
      images: imagesByProductId.get(product.id) || [],
    }));
    // Cache the results
    await this.cacheService.cacheSellerProducts(sellerId, productsWithImages);

    return productsWithImages;
  }

  // Get only main/primary image for a product (for thumbnails)
  async getProductMainImage(productId: string): Promise<Image | null> {
    const images = await this.imageService.findByEntity(productId, 'product');
    return images.find((img) => img.isMain) || images[0] || null;
  }

  // Get products with only main images (optimized for listings)
  async findAllWithMainImages(
    options?: ProductFilterOptions,
  ): Promise<ProductListResponse> {
    const result = await this.findAll(options);

    const productsWithMainImages = await Promise.all(
      result.products.map(async (product) => {
        const mainImage = await this.getProductMainImage(product.id);
        return { ...product, images: mainImage ? [mainImage] : [] };
      }),
    );

    return {
      ...result,
      products: productsWithMainImages,
    };
  }

  // Find active products within radiusKm of a point, nearest first
  async findNearby(
    latitude: number,
    longitude: number,
    radiusKm: number = 10,
    limit: number = 20,
  ): Promise<ProductWithImages[]> {
    // Haversine distance in km; least/greatest clamp acos input against
    // floating-point drift outside [-1, 1]
    const distanceExpr = `6371 * acos(least(1, greatest(-1,
      cos(radians(:lat)) * cos(radians(product.latitude)) *
      cos(radians(product.longitude) - radians(:lng)) +
      sin(radians(:lat)) * sin(radians(product.latitude)))))`;

    const products = await this.productRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.seller', 'seller')
      .leftJoinAndSelect('product.category', 'category')
      .addSelect(distanceExpr, 'distance')
      .where('product.status = :status', { status: ProductStatus.ACTIVE })
      .andWhere('product.latitude IS NOT NULL')
      .andWhere('product.longitude IS NOT NULL')
      .andWhere(`${distanceExpr} <= :radiusKm`)
      .orderBy('distance', 'ASC')
      .take(limit)
      .setParameters({ lat: latitude, lng: longitude, radiusKm })
      .getMany();

    const sanitized = this.sanitizeSellers(products);
    const imagesByProductId = await this.imageService.findByEntities(
      sanitized.map((product) => product.id),
      'product',
    );
    return sanitized.map((product) => ({
      ...product,
      images: imagesByProductId.get(product.id) || [],
    }));
  }

  // Advanced search with multiple filters
  async advancedSearch(
    searchDto: ProductSearchDto,
  ): Promise<ProductListResponse> {
    const queryBuilder = this.productRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.seller', 'seller')
      .leftJoinAndSelect('product.category', 'category')
      .where('product.status = :status', { status: ProductStatus.ACTIVE });

    // Text search
    if (searchDto.query) {
      queryBuilder.andWhere(
        '(product.title ILIKE :query OR product.description ILIKE :query)',
        { query: `%${searchDto.query}%` },
      );
    }

    // Category filter
    if (searchDto.categoryIds && searchDto.categoryIds.length > 0) {
      queryBuilder.andWhere('product.categoryId IN (:...categoryIds)', {
        categoryIds: searchDto.categoryIds,
      });
    }

    // Condition filter
    if (searchDto.conditions && searchDto.conditions.length > 0) {
      queryBuilder.andWhere('product.condition IN (:...conditions)', {
        conditions: searchDto.conditions,
      });
    }

    // Price range
    if (searchDto.minPrice !== undefined) {
      queryBuilder.andWhere('product.price >= :minPrice', {
        minPrice: searchDto.minPrice,
      });
    }
    if (searchDto.maxPrice !== undefined) {
      queryBuilder.andWhere('product.price <= :maxPrice', {
        maxPrice: searchDto.maxPrice,
      });
    }

    // Location-based search
    if (searchDto.location) {
      queryBuilder.andWhere('product.location ILIKE :location', {
        location: `%${searchDto.location}%`,
      });
    }

    // Brand filter
    if (searchDto.brand) {
      queryBuilder.andWhere('product.brand ILIKE :brand', {
        brand: `%${searchDto.brand}%`,
      });
    }

    // Warranty filter
    if (searchDto.hasWarranty !== undefined) {
      queryBuilder.andWhere('product.hasWarranty = :hasWarranty', {
        hasWarranty: searchDto.hasWarranty,
      });
    }

    // Negotiable filter
    if (searchDto.isNegotiable !== undefined) {
      queryBuilder.andWhere('product.isNegotiable = :isNegotiable', {
        isNegotiable: searchDto.isNegotiable,
      });
    }

    // Year range
    if (searchDto.minYear) {
      queryBuilder.andWhere('product.yearOfPurchase >= :minYear', {
        minYear: searchDto.minYear,
      });
    }
    if (searchDto.maxYear) {
      queryBuilder.andWhere('product.yearOfPurchase <= :maxYear', {
        maxYear: searchDto.maxYear,
      });
    }

    // Sorting
    const sortBy = searchDto.sortBy || 'createdAt';
    const sortOrder = searchDto.sortOrder || 'DESC';
    queryBuilder.orderBy(`product.${sortBy}`, sortOrder);

    // Pagination
    const page = searchDto.page || 1;
    const limit = searchDto.limit || 20;
    const skip = (page - 1) * limit;

    queryBuilder.skip(skip).take(limit);

    const [products, total] = await queryBuilder.getManyAndCount();

    return {
      products: this.sanitizeSellers(products),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }
}
