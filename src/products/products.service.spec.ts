import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { CategoryService } from '../category/category.service';
import { Image, ImageType } from '../images/entities/image.entity';
import { ImagesService } from '../images/images.service';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductQueryDto } from './dto/product-query.dto';
import {
  Product,
  ProductCondition,
  ProductStatus,
} from './entities/product.entity';
import { UserFavorite } from './entities/user-favorite.entity';
import { TransactionItem } from '../transaction/entities/transaction-item.entity';
import { ProductsService } from './products.service';
import { ProductCacheService } from './services/product-cache.service';

type MockedRepository<T extends object> = Partial<
  Record<keyof Repository<T>, jest.Mock>
>;

const makeProduct = (overrides: Partial<Product> = {}): Product =>
  ({
    id: 'product-1',
    title: 'Mechanical Keyboard',
    description: 'Used keyboard',
    price: 100,
    condition: ProductCondition.GOOD,
    status: ProductStatus.ACTIVE,
    attributes: {},
    location: 'Bangkok',
    latitude: 1,
    longitude: 1,
    seller: undefined as unknown as Product['seller'],
    sellerId: 'seller-1',
    favoritedBy: [],
    images: [],
    category: undefined as unknown as Product['category'],
    categoryId: 'category-1',
    isNegotiable: false,
    isAvailable: true,
    viewCount: 5,
    favoriteCount: 2,
    quantity: 3,
    originalPrice: 150,
    brand: 'Brand',
    model: 'Model',
    yearOfPurchase: 2024,
    hasWarranty: false,
    warrantyExpiration: undefined as unknown as Date,
    reasonForSelling: 'Upgrade',
    isUrgentSale: false,
    availableUntil: undefined as unknown as Date,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as Product;

const makeImage = (overrides: Partial<Image> = {}): Image =>
  ({
    id: 'img-1',
    url: 'https://example.com/1.jpg',
    publicId: 'public-1',
    alt: 'image',
    isMain: true,
    order: 0,
    width: 100,
    height: 100,
    format: 'jpg',
    type: ImageType.PRODUCT,
    entityId: 'product-1',
    entityType: 'product',
    product: undefined as unknown as Product,
    productId: 'product-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as Image;

const createQueryBuilderMock = (
  rows: Product[],
  total: number,
): {
  leftJoinAndSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  addSelect: jest.Mock;
  setParameter: jest.Mock;
  innerJoin: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  skip: jest.Mock;
  take: jest.Mock;
  getManyAndCount: jest.Mock;
} => {
  const qb = {
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    setParameter: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([rows, total]),
  };
  return qb;
};

describe('ProductsService', () => {
  let service: ProductsService;
  let productRepository: MockedRepository<Product>;
  let userFavoriteRepository: MockedRepository<UserFavorite>;
  let transactionItemRepository: MockedRepository<TransactionItem>;
  let cacheService: {
    invalidateProductCache: jest.Mock;
    getCachedProduct: jest.Mock;
    cacheProduct: jest.Mock;
    getCachedFeaturedProducts: jest.Mock;
    cacheFeaturedProducts: jest.Mock;
    getCachedSellerProducts: jest.Mock;
    cacheSellerProducts: jest.Mock;
  };
  let imageService: {
    addMultipleImages: jest.Mock;
    findByEntity: jest.Mock;
    findByEntities: jest.Mock;
    removeByEntity: jest.Mock;
    remove: jest.Mock;
    update: jest.Mock;
  };
  let categoryService: { findOne: jest.Mock };

  beforeEach(async () => {
    productRepository = {
      create: jest.fn(),
      save: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      increment: jest.fn(),
      decrement: jest.fn(),
      delete: jest.fn(),
      createQueryBuilder: jest.fn(),
    };

    userFavoriteRepository = {
      findOne: jest.fn(),
      remove: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      count: jest.fn(),
      find: jest.fn(),
    };

    transactionItemRepository = {
      // Product not ordered by default; the guard has its own test
      count: jest.fn().mockResolvedValue(0),
    };

    cacheService = {
      invalidateProductCache: jest.fn(),
      getCachedProduct: jest.fn(),
      cacheProduct: jest.fn(),
      getCachedFeaturedProducts: jest.fn(),
      cacheFeaturedProducts: jest.fn(),
      getCachedSellerProducts: jest.fn(),
      cacheSellerProducts: jest.fn(),
    };

    imageService = {
      addMultipleImages: jest.fn(),
      findByEntity: jest.fn(),
      findByEntities: jest.fn().mockResolvedValue(new Map()),
      removeByEntity: jest.fn(),
      remove: jest.fn(),
      update: jest.fn(),
    };

    categoryService = {
      findOne: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        {
          provide: getRepositoryToken(Product),
          useValue: productRepository,
        },
        {
          provide: getRepositoryToken(UserFavorite),
          useValue: userFavoriteRepository,
        },
        {
          provide: getRepositoryToken(TransactionItem),
          useValue: transactionItemRepository,
        },
        {
          provide: ProductCacheService,
          useValue: cacheService,
        },
        {
          provide: ImagesService,
          useValue: imageService,
        },
        {
          provide: CategoryService,
          useValue: categoryService,
        },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    const createDto: CreateProductDto = {
      title: 'Keyboard',
      description: 'Used keyboard',
      price: 100,
      condition: ProductCondition.GOOD,
      categoryId: 'category-1',
    };

    it('rejects when sellerId is missing', async () => {
      await expect(service.create(createDto, '')).rejects.toThrow(
        new BadRequestException('Seller ID is required'),
      );
    });

    it('rejects when category does not exist', async () => {
      categoryService.findOne.mockResolvedValue(null);

      await expect(service.create(createDto, 'seller-1')).rejects.toThrow(
        new NotFoundException('Category with ID category-1 not found'),
      );
    });

    it('creates product and invalidates cache', async () => {
      const product = makeProduct({
        sellerId: 'seller-1',
        categoryId: 'category-1',
      });
      categoryService.findOne.mockResolvedValue({ id: 'category-1' });
      productRepository.create?.mockReturnValue(product);
      productRepository.save?.mockResolvedValue(product);

      const result = await service.create(createDto, 'seller-1');

      expect(productRepository.create).toHaveBeenCalledWith({
        ...createDto,
        sellerId: 'seller-1',
      });
      expect(productRepository.save).toHaveBeenCalledWith(product);
      expect(cacheService.invalidateProductCache).toHaveBeenCalledWith(
        product.id,
        'seller-1',
        'category-1',
      );
      expect(result).toEqual(product);
    });

    it('uploads images when files are provided', async () => {
      const files = [{ originalname: 'a.jpg' }] as Express.Multer.File[];
      const product = makeProduct({ sellerId: 'seller-1' });
      categoryService.findOne.mockResolvedValue({ id: 'category-1' });
      productRepository.create?.mockReturnValue(product);
      productRepository.save?.mockResolvedValue(product);
      imageService.addMultipleImages.mockResolvedValue([makeImage()]);

      await service.create(createDto, 'seller-1', files);

      expect(imageService.addMultipleImages).toHaveBeenCalledWith(files, {
        type: ImageType.PRODUCT,
        entityId: product.id,
        entityType: 'product',
      });
    });

    it('does not fail create when image upload fails', async () => {
      const files = [{ originalname: 'a.jpg' }] as Express.Multer.File[];
      const product = makeProduct({ sellerId: 'seller-1' });
      categoryService.findOne.mockResolvedValue({ id: 'category-1' });
      productRepository.create?.mockReturnValue(product);
      productRepository.save?.mockResolvedValue(product);
      imageService.addMultipleImages.mockRejectedValue(
        new Error('cloudinary down'),
      );

      await expect(
        service.create(createDto, 'seller-1', files),
      ).resolves.toEqual(product);
    });
  });

  describe('findAll', () => {
    it('returns paginated products from query builder', async () => {
      const rows = [makeProduct({ id: 'product-1' })];
      const qb = createQueryBuilderMock(rows, 1);
      productRepository.createQueryBuilder?.mockReturnValue(qb);

      const result = await service.findAll({
        page: 2,
        limit: 10,
        search: 'keyboard',
        sortBy: 'relevance',
      });

      expect(productRepository.createQueryBuilder).toHaveBeenCalledWith(
        'product',
      );
      expect(qb.where).toHaveBeenCalledWith('product.status = :status', {
        status: ProductStatus.ACTIVE,
      });
      expect(qb.andWhere).toHaveBeenCalledWith('product.quantity > 0');
      expect(qb.addSelect).toHaveBeenCalled();
      expect(qb.skip).toHaveBeenCalledWith(10);
      expect(qb.take).toHaveBeenCalledWith(10);
      expect(result).toEqual({
        products: rows,
        total: 1,
        page: 2,
        totalPages: 1,
      });
    });

    it('can include images and favorite status decoration', async () => {
      const rows = [makeProduct({ id: 'product-1' })];
      const qb = createQueryBuilderMock(rows, 1);
      productRepository.createQueryBuilder?.mockReturnValue(qb);
      imageService.findByEntities.mockResolvedValue(
        new Map([['product-1', [makeImage({ entityId: 'product-1' })]]]),
      );
      userFavoriteRepository.find?.mockResolvedValue([
        { productId: 'product-1' },
      ]);

      const result = await service.findAll({
        includeImages: true,
        userId: 'user-1',
      });

      expect(imageService.findByEntities).toHaveBeenCalledWith(
        ['product-1'],
        'product',
      );
      expect(userFavoriteRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-1',
            productId: In(['product-1']),
          },
          select: ['productId'],
        }),
      );
      expect(result.products[0]).toEqual(
        expect.objectContaining({ isFavorited: true }),
      );
    });
  });

  describe('findOne', () => {
    it('returns cached product when incrementView is false and cache exists', async () => {
      const cached = makeProduct({ id: 'product-1' });
      cacheService.getCachedProduct.mockResolvedValue(cached);

      const result = await service.findOne('product-1', false);

      expect(cacheService.getCachedProduct).toHaveBeenCalledWith('product-1');
      expect(productRepository.findOne).not.toHaveBeenCalled();
      expect(result).toEqual(cached);
    });

    it('fetches product, images, increments view count, and invalidates cache', async () => {
      const product = makeProduct({ id: 'product-1', viewCount: 5 });
      productRepository.findOne?.mockResolvedValue(product);
      imageService.findByEntity.mockResolvedValue([
        makeImage({ entityId: product.id }),
      ]);
      productRepository.increment?.mockResolvedValue({ affected: 1 });

      const result = await service.findOne(product.id, true);

      expect(productRepository.findOne).toHaveBeenCalledWith({
        where: { id: product.id },
        relations: ['seller', 'category'],
      });
      expect(productRepository.increment).toHaveBeenCalledWith(
        { id: product.id },
        'viewCount',
        1,
      );
      expect(cacheService.invalidateProductCache).toHaveBeenCalledWith(
        product.id,
        product.sellerId,
        product.categoryId,
      );
      expect(result).toEqual(
        expect.objectContaining({
          id: product.id,
          viewCount: 6,
        }),
      );
    });

    it('fetches product and caches it when incrementView is false', async () => {
      const product = makeProduct({ id: 'product-1' });
      cacheService.getCachedProduct.mockResolvedValue(null);
      productRepository.findOne?.mockResolvedValue(product);
      imageService.findByEntity.mockResolvedValue([]);

      const result = await service.findOne(product.id, false);

      expect(cacheService.cacheProduct).toHaveBeenCalledWith(product);
      expect(productRepository.increment).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ id: product.id }));
    });

    it('throws when product does not exist', async () => {
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.findOne('missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });
  });

  describe('update', () => {
    it('blocks non-owner update', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
        );

      await expect(
        service.update('product-1', { title: 'Updated' }, 'other-user'),
      ).rejects.toThrow(
        new ForbiddenException('You can only update your own products'),
      );
    });

    it('blocks disallowed non-admin status transitions', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(makeProduct({ sellerId: 'seller-1' }));

      await expect(
        service.update(
          'product-1',
          { status: ProductStatus.SOLD },
          'seller-1',
          false,
        ),
      ).rejects.toThrow(
        new BadRequestException('You can only set status to ACTIVE or HIDDEN'),
      );
    });

    it('throws when replacing images fails', async () => {
      const files = [{ originalname: 'img.jpg' }] as Express.Multer.File[];
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
        );
      imageService.findByEntity.mockResolvedValue([]);
      imageService.addMultipleImages.mockRejectedValue(
        new Error('upload failed'),
      );

      await expect(
        service.update(
          'product-1',
          { title: 'Updated' },
          'seller-1',
          false,
          files,
        ),
      ).rejects.toThrow(
        new BadRequestException('Failed to update product images'),
      );
    });

    it('updates product and invalidates cache', async () => {
      const existing = makeProduct({
        id: 'product-1',
        sellerId: 'seller-1',
        categoryId: 'category-1',
      });
      const updated = makeProduct({ ...existing, title: 'Updated' });
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce(updated);
      productRepository.update?.mockResolvedValue({ affected: 1 });

      const result = await service.update(
        existing.id,
        { title: 'Updated' },
        existing.sellerId,
      );

      expect(productRepository.update).toHaveBeenCalledWith(existing.id, {
        title: 'Updated',
      });
      expect(cacheService.invalidateProductCache).toHaveBeenCalledWith(
        existing.id,
        existing.sellerId,
        existing.categoryId,
      );
      expect(result.title).toBe('Updated');
    });

    describe('photos', () => {
      const files = [{ originalname: 'new.jpg' }] as Express.Multer.File[];
      const mainImage = makeImage({ id: 'img-1', isMain: true, order: 0 });
      const secondImage = makeImage({ id: 'img-2', isMain: false, order: 1 });

      beforeEach(() => {
        jest
          .spyOn(service, 'findOne')
          .mockResolvedValue(
            makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
          );
        productRepository.update?.mockResolvedValue({ affected: 1 });
      });

      it('adds uploaded photos without deleting the existing ones', async () => {
        imageService.findByEntity.mockResolvedValue([mainImage, secondImage]);
        imageService.addMultipleImages.mockResolvedValue([
          makeImage({ id: 'img-3', isMain: false, order: 2 }),
        ]);

        await service.update(
          'product-1',
          { title: 'Updated' },
          'seller-1',
          false,
          files,
        );

        expect(imageService.addMultipleImages).toHaveBeenCalledWith(files, {
          type: ImageType.PRODUCT,
          entityId: 'product-1',
          entityType: 'product',
        });
        expect(imageService.remove).not.toHaveBeenCalled();
        expect(productRepository.update).toHaveBeenCalledWith('product-1', {
          title: 'Updated',
        });
      });

      it('deletes only the removed photos and promotes a new main one', async () => {
        imageService.findByEntity
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([secondImage]);

        await service.update(
          'product-1',
          { title: 'Updated', removeImageIds: ['img-1'] },
          'seller-1',
        );

        expect(imageService.remove).toHaveBeenCalledTimes(1);
        expect(imageService.remove).toHaveBeenCalledWith('img-1');
        expect(imageService.update).toHaveBeenCalledWith('img-2', {
          isMain: true,
        });
        // removeImageIds is not a product column
        expect(productRepository.update).toHaveBeenCalledWith('product-1', {
          title: 'Updated',
        });
      });

      it('uploads new photos before deleting removed ones', async () => {
        const calls: string[] = [];
        imageService.findByEntity
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([
            secondImage,
            makeImage({ id: 'img-3', isMain: false, order: 2 }),
          ]);
        imageService.addMultipleImages.mockImplementation(() => {
          calls.push('add');
          return Promise.resolve([]);
        });
        imageService.remove.mockImplementation(() => {
          calls.push('remove');
          return Promise.resolve();
        });

        await service.update(
          'product-1',
          { removeImageIds: ['img-1'] },
          'seller-1',
          false,
          files,
        );

        expect(calls).toEqual(['add', 'remove']);
      });

      it('keeps every existing photo when the upload fails', async () => {
        imageService.findByEntity.mockResolvedValue([mainImage, secondImage]);
        imageService.addMultipleImages.mockRejectedValue(
          new Error('upload failed'),
        );

        await expect(
          service.update(
            'product-1',
            { removeImageIds: ['img-1'] },
            'seller-1',
            false,
            files,
          ),
        ).rejects.toThrow(
          new BadRequestException('Failed to update product images'),
        );
        expect(imageService.remove).not.toHaveBeenCalled();
        expect(productRepository.update).not.toHaveBeenCalled();
      });

      it("refuses to remove a photo from another seller's listing", async () => {
        imageService.findByEntity.mockResolvedValue([mainImage, secondImage]);

        await expect(
          service.update(
            'product-1',
            { removeImageIds: ['someone-elses-image'] },
            'seller-1',
            false,
            files,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(imageService.addMultipleImages).not.toHaveBeenCalled();
        expect(imageService.remove).not.toHaveBeenCalled();
      });

      it('skips the column update when only photos changed', async () => {
        imageService.findByEntity
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([mainImage]);

        await service.update(
          'product-1',
          { removeImageIds: ['img-2'] },
          'seller-1',
        );

        expect(imageService.remove).toHaveBeenCalledWith('img-2');
        // The main photo survived, so nothing is promoted
        expect(imageService.update).not.toHaveBeenCalled();
        expect(productRepository.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('remove', () => {
    it('blocks non-owner delete', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
        );

      await expect(service.remove('product-1', 'other-user')).rejects.toThrow(
        new ForbiddenException('You can only delete your own products'),
      );
    });

    it('deletes product, images, and invalidates cache', async () => {
      const product = makeProduct({
        id: 'product-1',
        sellerId: 'seller-1',
        categoryId: 'category-1',
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(product);
      imageService.removeByEntity.mockResolvedValue(undefined);
      productRepository.delete?.mockResolvedValue({ affected: 1 });

      await service.remove(product.id, product.sellerId);

      expect(imageService.removeByEntity).toHaveBeenCalledWith(
        product.id,
        'product',
      );
      expect(productRepository.delete).toHaveBeenCalledWith(product.id);
      expect(cacheService.invalidateProductCache).toHaveBeenCalledWith(
        product.id,
        product.sellerId,
        product.categoryId,
      );
    });

    // The transaction_item FK is ON DELETE NO ACTION, so this delete can
    // never succeed — it used to surface as a 500 from Postgres.
    it('refuses to delete a product that has been ordered', async () => {
      const product = makeProduct({ id: 'product-1', sellerId: 'seller-1' });
      jest.spyOn(service, 'findOne').mockResolvedValue(product);
      transactionItemRepository.count?.mockResolvedValue(1);

      await expect(
        service.remove(product.id, product.sellerId),
      ).rejects.toThrow(ConflictException);

      // Critically, the images survive: the old order destroyed them in
      // Cloudinary and only then hit the database rejection
      expect(imageService.removeByEntity).not.toHaveBeenCalled();
      expect(productRepository.delete).not.toHaveBeenCalled();
    });
  });

  describe('toggleFavorite', () => {
    it('throws when product is missing', async () => {
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.toggleFavorite('user-1', 'missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });

    it('throws when product is unavailable', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ id: 'product-1', isAvailable: false }),
      );

      await expect(
        service.toggleFavorite('user-1', 'product-1'),
      ).rejects.toThrow(
        new BadRequestException('Product with ID product-1 is not available'),
      );
    });

    it('removes existing favorite and decrements count', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ id: 'product-1' }),
      );
      userFavoriteRepository.findOne?.mockResolvedValue({
        id: 'fav-1',
        userId: 'user-1',
        productId: 'product-1',
      });
      userFavoriteRepository.remove?.mockResolvedValue(undefined);
      productRepository.decrement?.mockResolvedValue({ affected: 1 });
      userFavoriteRepository.count?.mockResolvedValue(3);

      const result = await service.toggleFavorite('user-1', 'product-1');

      expect(userFavoriteRepository.remove).toHaveBeenCalled();
      expect(productRepository.decrement).toHaveBeenCalledWith(
        { id: 'product-1' },
        'favoriteCount',
        1,
      );
      expect(result).toEqual({
        isFavorited: false,
        favoriteCount: 3,
        message: 'Removed from favorites',
      });
    });

    it('adds favorite and increments count when not yet favorited', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ id: 'product-1' }),
      );
      userFavoriteRepository.findOne?.mockResolvedValue(null);
      userFavoriteRepository.create?.mockReturnValue({
        userId: 'user-1',
        productId: 'product-1',
      });
      userFavoriteRepository.save?.mockResolvedValue(undefined);
      productRepository.increment?.mockResolvedValue({ affected: 1 });
      userFavoriteRepository.count?.mockResolvedValue(4);

      const result = await service.toggleFavorite('user-1', 'product-1');

      expect(userFavoriteRepository.create).toHaveBeenCalledWith({
        userId: 'user-1',
        productId: 'product-1',
      });
      expect(productRepository.increment).toHaveBeenCalledWith(
        { id: 'product-1' },
        'favoriteCount',
        1,
      );
      expect(result).toEqual({
        isFavorited: true,
        favoriteCount: 4,
        message: 'Added to favorites',
      });
    });
  });

  describe('favorites utilities', () => {
    it('getUserFavorites delegates to findAll with favorited=true', async () => {
      const queryDto: ProductQueryDto = { page: 2, limit: 5 };
      const findAllSpy = jest.spyOn(service, 'findAll').mockResolvedValue({
        products: [makeProduct()],
        total: 1,
        page: 2,
        totalPages: 1,
      });

      const result = await service.getUserFavorites('user-1', queryDto);

      expect(findAllSpy).toHaveBeenCalledWith({
        ...queryDto,
        favorited: true,
        userId: 'user-1',
      });
      expect(Array.isArray(result.products)).toBe(true);
      expect(result.total).toBe(1);
      expect(result.page).toBe(2);
      expect(result.totalPages).toBe(1);
    });

    it('getFavoriteCount proxies repository count', async () => {
      userFavoriteRepository.count?.mockResolvedValue(7);

      await expect(service.getFavoriteCount('user-1')).resolves.toBe(7);
      expect(userFavoriteRepository.count).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
    });

    it('clearAllFavorites removes all user favorites and returns count', async () => {
      const favorites = [
        { id: 'fav-1', userId: 'user-1', productId: 'p1' },
        { id: 'fav-2', userId: 'user-1', productId: 'p2' },
      ];
      userFavoriteRepository.find?.mockResolvedValue(favorites);
      userFavoriteRepository.remove?.mockResolvedValue(undefined);

      const result = await service.clearAllFavorites('user-1');

      expect(userFavoriteRepository.remove).toHaveBeenCalledWith(favorites);
      expect(result).toEqual({
        message: 'All favorites cleared',
        count: 2,
      });
    });
  });

  describe('featured and seller products', () => {
    it('returns cached featured products when available', async () => {
      const cached = [makeProduct()];
      cacheService.getCachedFeaturedProducts.mockResolvedValue(cached);

      const result = await service.getFeaturedProducts(5);

      expect(productRepository.find).not.toHaveBeenCalled();
      expect(result).toEqual(cached);
    });

    it('fetches and caches featured products on cache miss', async () => {
      const products = [makeProduct()];
      cacheService.getCachedFeaturedProducts.mockResolvedValue(null);
      productRepository.find?.mockResolvedValue(products);

      const result = await service.getFeaturedProducts(5);

      expect(productRepository.find).toHaveBeenCalledWith({
        where: { status: ProductStatus.ACTIVE },
        order: { viewCount: 'DESC', createdAt: 'DESC' },
        take: 5,
        relations: ['seller', 'category'],
      });
      expect(cacheService.cacheFeaturedProducts).toHaveBeenCalledWith(
        products,
        5,
      );
      expect(result).toEqual(products);
    });

    it('returns cached seller products when available', async () => {
      const cached = [makeProduct()];
      cacheService.getCachedSellerProducts.mockResolvedValue(cached);

      const result = await service.getSellerProducts('seller-1');

      expect(productRepository.find).not.toHaveBeenCalled();
      expect(result).toEqual(cached);
    });

    it('fetches seller products with images and caches them', async () => {
      const products = [makeProduct({ id: 'product-1', sellerId: 'seller-1' })];
      const image = makeImage({ entityId: 'product-1' });
      cacheService.getCachedSellerProducts.mockResolvedValue(null);
      productRepository.find?.mockResolvedValue(products);
      imageService.findByEntities.mockResolvedValue(
        new Map([['product-1', [image]]]),
      );

      const result = await service.getSellerProducts('seller-1');

      expect(productRepository.find).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        relations: ['category'],
        order: { createdAt: 'DESC' },
      });
      expect(cacheService.cacheSellerProducts).toHaveBeenCalledWith(
        'seller-1',
        expect.any(Array),
      );
      expect(result[0]).toEqual(expect.objectContaining({ images: [image] }));
    });
  });

  describe('product image helpers', () => {
    it('returns main image when one exists', async () => {
      const second = makeImage({ id: 'img-2', isMain: false });
      const main = makeImage({ id: 'img-1', isMain: true });
      imageService.findByEntity.mockResolvedValue([second, main]);

      const result = await service.getProductMainImage('product-1');

      expect(result?.id).toBe('img-1');
    });

    it('falls back to first image, or null if no images', async () => {
      const first = makeImage({ id: 'img-1', isMain: false });
      imageService.findByEntity
        .mockResolvedValueOnce([first])
        .mockResolvedValueOnce([]);

      await expect(service.getProductMainImage('product-1')).resolves.toEqual(
        first,
      );
      await expect(
        service.getProductMainImage('product-1'),
      ).resolves.toBeNull();
    });
  });
});
