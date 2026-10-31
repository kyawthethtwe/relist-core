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
import { Image } from '../images/entities/image.entity';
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
import { UserRole } from '../users/entities/user/user.entity';
import { ProductsService } from './products.service';
import { ProductCacheService } from './services/product-cache.service';

type MockedRepository<T extends object> = Partial<
  Record<keyof Repository<T>, jest.Mock>
>;

// The favourite writes run in productRepository.manager.transaction; the
// callback gets this manager, whose query builder answers execute() with
// whatever each test queues
const createEntityManagerMock = () => {
  const qb = {
    insert: jest.fn().mockReturnThis(),
    into: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    orIgnore: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    returning: jest.fn().mockReturnThis(),
    execute: jest.fn(),
  };
  const manager = {
    createQueryBuilder: jest.fn(() => qb),
    delete: jest.fn(),
    findOne: jest.fn(),
  };
  return { qb, manager };
};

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
    seller: undefined as unknown as Product['seller'],
    sellerId: 'seller-1',
    favoritedBy: [],
    images: [],
    category: undefined as unknown as Product['category'],
    categoryId: 'category-1',
    viewCount: 5,
    favoriteCount: 2,
    quantity: 3,
    originalPrice: 150,
    brand: 'Brand',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as Product;

const makeImage = (overrides: Partial<Image> = {}): Image =>
  ({
    id: 'img-1',
    url: 'https://example.com/1.jpg',
    publicId: 'public-1',
    isMain: true,
    order: 0,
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
  leftJoin: jest.Mock;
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
    leftJoin: jest.fn().mockReturnThis(),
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
  let productRepository: Omit<MockedRepository<Product>, 'manager'> & {
    manager: { transaction: jest.Mock };
  };
  let entityManager: ReturnType<typeof createEntityManagerMock>;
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
    addProductImages: jest.Mock;
    findByProduct: jest.Mock;
    findCoversByProducts: jest.Mock;
    removeByProduct: jest.Mock;
    remove: jest.Mock;
    setCover: jest.Mock;
  };
  let categoryService: { findOne: jest.Mock };

  beforeEach(async () => {
    entityManager = createEntityManagerMock();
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
      manager: {
        transaction: jest.fn(
          (work: (manager: typeof entityManager.manager) => unknown) =>
            work(entityManager.manager),
        ),
      },
    };

    userFavoriteRepository = {
      findOne: jest.fn(),
      remove: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      count: jest.fn(),
      find: jest.fn(),
      exists: jest.fn().mockResolvedValue(false),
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
      addProductImages: jest.fn(),
      findByProduct: jest.fn(),
      findCoversByProducts: jest.fn().mockResolvedValue(new Map()),
      removeByProduct: jest.fn(),
      remove: jest.fn(),
      setCover: jest.fn(),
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
      imageService.addProductImages.mockResolvedValue([makeImage()]);

      await service.create(createDto, 'seller-1', files);

      expect(imageService.addProductImages).toHaveBeenCalledWith(
        product.id,
        files,
      );
    });

    it('removes the listing and fails create when image upload fails', async () => {
      const files = [{ originalname: 'a.jpg' }] as Express.Multer.File[];
      const product = makeProduct({ sellerId: 'seller-1' });
      categoryService.findOne.mockResolvedValue({ id: 'category-1' });
      productRepository.create?.mockReturnValue(product);
      productRepository.save?.mockResolvedValue(product);
      imageService.addProductImages.mockRejectedValue(
        new Error('cloudinary down'),
      );

      await expect(
        service.create(createDto, 'seller-1', files),
      ).rejects.toThrow(
        new BadRequestException('Failed to upload product images'),
      );
      expect(productRepository.delete).toHaveBeenCalledWith(product.id);
      expect(cacheService.invalidateProductCache).not.toHaveBeenCalled();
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
      // Only what a card shows of the seller
      expect(qb.leftJoin).toHaveBeenCalledWith('product.seller', 'seller');
      expect(qb.addSelect).toHaveBeenCalledWith([
        'seller.id',
        'seller.name',
        'seller.avatarUrl',
      ]);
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
      const cover = makeImage();
      imageService.findCoversByProducts.mockResolvedValue(
        new Map([['product-1', cover]]),
      );
      userFavoriteRepository.find?.mockResolvedValue([
        { productId: 'product-1' },
      ]);

      const result = await service.findAll({
        includeImages: true,
        userId: 'user-1',
      });

      expect(imageService.findCoversByProducts).toHaveBeenCalledWith([
        'product-1',
      ]);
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
        expect.objectContaining({ isFavorited: true, images: [cover] }),
      );
    });

    it('filters by several categories and conditions at once', async () => {
      const qb = createQueryBuilderMock([], 0);
      productRepository.createQueryBuilder?.mockReturnValue(qb);

      await service.findAll({
        categorySlug: ['fashion', 'books'],
        condition: [ProductCondition.NEW, ProductCondition.GOOD],
      });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'category.slug IN (:...categorySlug)',
        { categorySlug: ['fashion', 'books'] },
      );
      expect(qb.andWhere).toHaveBeenCalledWith(
        'product.condition IN (:...condition)',
        { condition: [ProductCondition.NEW, ProductCondition.GOOD] },
      );
    });

    it('skips empty category and condition lists', async () => {
      const qb = createQueryBuilderMock([], 0);
      productRepository.createQueryBuilder?.mockReturnValue(qb);

      await service.findAll({ categorySlug: [], condition: [] });

      expect(qb.andWhere).toHaveBeenCalledTimes(1);
      expect(qb.andWhere).toHaveBeenCalledWith('product.quantity > 0');
    });
  });

  describe('getFacets', () => {
    const facetQueryBuilder = (raw: unknown) => ({
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue(raw),
      getRawMany: jest.fn().mockResolvedValue(raw),
    });
    const filtersOn = (qb: ReturnType<typeof facetQueryBuilder>) =>
      qb.andWhere.mock.calls.map(([sql]: [string]) => sql);

    it('counts each group without its own filter', async () => {
      const priceQb = facetQueryBuilder({
        min: '200',
        max: '16900',
        range0: '4',
        range1: '5',
        range2: '3',
        range3: '0',
      });
      const categoryQb = facetQueryBuilder([{ slug: 'fashion', count: '2' }]);
      const conditionQb = facetQueryBuilder([{ value: 'good', count: '7' }]);
      productRepository.createQueryBuilder
        ?.mockReturnValueOnce(priceQb)
        .mockReturnValueOnce(categoryQb)
        .mockReturnValueOnce(conditionQb);

      const result = await service.getFacets({
        categorySlug: ['fashion'],
        condition: [ProductCondition.GOOD],
        minPrice: 100,
        maxPrice: 500,
      });

      expect(result).toEqual({
        price: {
          min: 200,
          max: 16900,
          ranges: [
            { max: 1000, count: 4 },
            { min: 1000, max: 5000, count: 5 },
            { min: 5000, max: 20000, count: 3 },
            { min: 20000, count: 0 },
          ],
        },
        categories: [{ slug: 'fashion', count: 2 }],
        conditions: [{ value: 'good', count: 7 }],
      });

      const quantity = 'product.quantity > 0';
      const category = 'category.slug IN (:...categorySlug)';
      const condition = 'product.condition IN (:...condition)';
      const minPrice = 'product.price >= :minPrice';
      const maxPrice = 'product.price <= :maxPrice';
      expect(filtersOn(priceQb)).toEqual([quantity, category, condition]);
      expect(filtersOn(categoryQb)).toEqual([
        quantity,
        condition,
        minPrice,
        maxPrice,
      ]);
      expect(filtersOn(conditionQb)).toEqual([
        quantity,
        category,
        minPrice,
        maxPrice,
      ]);
    });

    it('only counts listings a buyer can get', async () => {
      const qb = facetQueryBuilder([]);
      productRepository.createQueryBuilder?.mockReturnValue(qb);

      await service.getFacets({});

      expect(qb.where).toHaveBeenCalledWith('product.status = :status', {
        status: ProductStatus.ACTIVE,
      });
      expect(qb.andWhere).toHaveBeenCalledWith('product.quantity > 0');
    });

    it('has no price bounds when nothing matches', async () => {
      const priceQb = facetQueryBuilder({
        min: null,
        max: null,
        range0: '0',
        range1: '0',
        range2: '0',
        range3: '0',
      });
      productRepository.createQueryBuilder
        ?.mockReturnValueOnce(priceQb)
        .mockReturnValue(facetQueryBuilder([]));

      const { price } = await service.getFacets({ search: 'nothing' });

      expect(price.min).toBeNull();
      expect(price.max).toBeNull();
    });
  });

  describe('findOne', () => {
    const viewer = { id: 'buyer-1', role: UserRole.USER };

    it('counts a view without flushing any cache', async () => {
      const product = makeProduct({ id: 'product-1', viewCount: 5 });
      productRepository.findOne?.mockResolvedValue(product);
      imageService.findByProduct.mockResolvedValue([makeImage()]);
      productRepository.increment?.mockResolvedValue({ affected: 1 });

      const result = await service.findOne(product.id);

      expect(productRepository.findOne).toHaveBeenCalledWith({
        where: { id: product.id },
        relations: ['seller', 'category'],
      });
      expect(productRepository.increment).toHaveBeenCalledWith(
        { id: product.id },
        'viewCount',
        1,
      );
      // Every page view used to wipe the featured, search, seller and
      // category caches
      expect(cacheService.invalidateProductCache).not.toHaveBeenCalled();
      expect(cacheService.cacheProduct).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({
          id: product.id,
          viewCount: 6,
        }),
      );
    });

    it("does not count the seller's own view", async () => {
      const product = makeProduct({ id: 'product-1', viewCount: 5 });
      productRepository.findOne?.mockResolvedValue(product);
      imageService.findByProduct.mockResolvedValue([]);

      const result = await service.findOne(product.id, {
        id: product.sellerId,
        role: UserRole.USER,
      });

      expect(productRepository.increment).not.toHaveBeenCalled();
      expect(result.viewCount).toBe(5);
    });

    it('says whether a signed-in viewer has favourited the listing', async () => {
      productRepository.findOne?.mockResolvedValue(makeProduct());
      imageService.findByProduct.mockResolvedValue([]);
      userFavoriteRepository.exists?.mockResolvedValue(true);

      const result = await service.findOne('product-1', viewer);

      expect(userFavoriteRepository.exists).toHaveBeenCalledWith({
        where: { userId: viewer.id, productId: 'product-1' },
      });
      expect(result.isFavorited).toBe(true);
    });

    it('leaves isFavorited out for anonymous requests', async () => {
      productRepository.findOne?.mockResolvedValue(makeProduct());
      imageService.findByProduct.mockResolvedValue([]);

      const result = await service.findOne('product-1');

      expect(userFavoriteRepository.exists).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('isFavorited');
    });

    it.each([ProductStatus.SOLD, ProductStatus.RESERVED])(
      'shows a %s listing to anyone',
      async (status) => {
        productRepository.findOne?.mockResolvedValue(makeProduct({ status }));
        imageService.findByProduct.mockResolvedValue([]);

        await expect(service.findOne('product-1')).resolves.toEqual(
          expect.objectContaining({ status }),
        );
      },
    );

    it.each([ProductStatus.HIDDEN])(
      'returns 404 for a %s listing to anyone but its seller or an admin',
      async (status) => {
        productRepository.findOne?.mockResolvedValue(makeProduct({ status }));

        await expect(service.findOne('product-1')).rejects.toThrow(
          new NotFoundException('Product with ID product-1 not found'),
        );
        await expect(service.findOne('product-1', viewer)).rejects.toThrow(
          NotFoundException,
        );
        expect(productRepository.increment).not.toHaveBeenCalled();
      },
    );

    it('lets the seller open their own hidden listing', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ status: ProductStatus.HIDDEN, sellerId: 'seller-1' }),
      );
      imageService.findByProduct.mockResolvedValue([]);

      await expect(
        service.findOne('product-1', { id: 'seller-1', role: UserRole.USER }),
      ).resolves.toEqual(
        expect.objectContaining({ status: ProductStatus.HIDDEN }),
      );
    });

    it('lets an admin open a hidden listing', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ status: ProductStatus.HIDDEN }),
      );
      imageService.findByProduct.mockResolvedValue([]);

      await expect(
        service.findOne('product-1', { id: 'admin-1', role: UserRole.ADMIN }),
      ).resolves.toEqual(expect.objectContaining({ id: 'product-1' }));
    });

    it('throws when product does not exist', async () => {
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.findOne('missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });
  });

  describe('findById', () => {
    it('returns the cached product when there is one', async () => {
      const cached = makeProduct({ id: 'product-1' });
      cacheService.getCachedProduct.mockResolvedValue(cached);

      const result = await service.findById('product-1');

      expect(cacheService.getCachedProduct).toHaveBeenCalledWith('product-1');
      expect(productRepository.findOne).not.toHaveBeenCalled();
      expect(result).toEqual(cached);
    });

    it('fetches and caches the product on a miss, without counting a view', async () => {
      const product = makeProduct({
        id: 'product-1',
        status: ProductStatus.HIDDEN,
      });
      cacheService.getCachedProduct.mockResolvedValue(null);
      productRepository.findOne?.mockResolvedValue(product);
      imageService.findByProduct.mockResolvedValue([]);

      const result = await service.findById(product.id);

      expect(cacheService.cacheProduct).toHaveBeenCalledWith(product);
      expect(productRepository.increment).not.toHaveBeenCalled();
      // Callers do their own ownership check, so hidden listings load too
      expect(result).toEqual(expect.objectContaining({ id: product.id }));
    });

    it('throws when product does not exist', async () => {
      cacheService.getCachedProduct.mockResolvedValue(null);
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.findById('missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });
  });

  // The seller's edit page: authenticated, so an expired token is refreshed
  // instead of a hidden listing reading as 404
  describe('findOwn', () => {
    const hidden = () =>
      makeProduct({
        id: 'product-1',
        sellerId: 'seller-1',
        status: ProductStatus.HIDDEN,
      });

    it("returns the seller's own hidden listing, without counting a view", async () => {
      productRepository.findOne?.mockResolvedValue(hidden());
      imageService.findByProduct.mockResolvedValue([makeImage()]);

      const result = await service.findOwn('product-1', {
        id: 'seller-1',
        role: UserRole.USER,
      });

      expect(result).toEqual(
        expect.objectContaining({
          id: 'product-1',
          status: ProductStatus.HIDDEN,
          images: [expect.objectContaining({ id: 'img-1' })],
        }),
      );
      expect(productRepository.increment).not.toHaveBeenCalled();
      // Read fresh, not from the product cache
      expect(cacheService.getCachedProduct).not.toHaveBeenCalled();
    });

    it("answers 404 for someone else's listing", async () => {
      productRepository.findOne?.mockResolvedValue(hidden());

      await expect(
        service.findOwn('product-1', { id: 'other-user', role: UserRole.USER }),
      ).rejects.toThrow(NotFoundException);
    });

    it('lets an admin load any listing', async () => {
      productRepository.findOne?.mockResolvedValue(hidden());
      imageService.findByProduct.mockResolvedValue([]);

      await expect(
        service.findOwn('product-1', { id: 'admin-1', role: UserRole.ADMIN }),
      ).resolves.toEqual(expect.objectContaining({ id: 'product-1' }));
    });
  });

  describe('update', () => {
    it('blocks non-owner update', async () => {
      jest
        .spyOn(service, 'findById')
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
        .spyOn(service, 'findById')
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
        .spyOn(service, 'findById')
        .mockResolvedValue(
          makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
        );
      imageService.findByProduct.mockResolvedValue([]);
      imageService.addProductImages.mockRejectedValue(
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
        .spyOn(service, 'findById')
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
          .spyOn(service, 'findById')
          .mockResolvedValue(
            makeProduct({ id: 'product-1', sellerId: 'seller-1' }),
          );
        productRepository.update?.mockResolvedValue({ affected: 1 });
      });

      it('adds uploaded photos without deleting the existing ones', async () => {
        imageService.findByProduct.mockResolvedValue([mainImage, secondImage]);
        imageService.addProductImages.mockResolvedValue([
          makeImage({ id: 'img-3', isMain: false, order: 2 }),
        ]);

        await service.update(
          'product-1',
          { title: 'Updated' },
          'seller-1',
          false,
          files,
        );

        expect(imageService.addProductImages).toHaveBeenCalledWith(
          'product-1',
          files,
        );
        expect(imageService.remove).not.toHaveBeenCalled();
        expect(productRepository.update).toHaveBeenCalledWith('product-1', {
          title: 'Updated',
        });
      });

      it('deletes only the removed photos and promotes a new main one', async () => {
        imageService.findByProduct
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([secondImage]);

        await service.update(
          'product-1',
          { title: 'Updated', removeImageIds: ['img-1'] },
          'seller-1',
        );

        expect(imageService.remove).toHaveBeenCalledTimes(1);
        expect(imageService.remove).toHaveBeenCalledWith('img-1');
        expect(imageService.setCover).toHaveBeenCalledWith('img-2');
        // removeImageIds is not a product column
        expect(productRepository.update).toHaveBeenCalledWith('product-1', {
          title: 'Updated',
        });
      });

      it('uploads new photos before deleting removed ones', async () => {
        const calls: string[] = [];
        imageService.findByProduct
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([
            secondImage,
            makeImage({ id: 'img-3', isMain: false, order: 2 }),
          ]);
        imageService.addProductImages.mockImplementation(() => {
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
        imageService.findByProduct.mockResolvedValue([mainImage, secondImage]);
        imageService.addProductImages.mockRejectedValue(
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
        imageService.findByProduct.mockResolvedValue([mainImage, secondImage]);

        await expect(
          service.update(
            'product-1',
            { removeImageIds: ['someone-elses-image'] },
            'seller-1',
            false,
            files,
          ),
        ).rejects.toThrow(BadRequestException);
        expect(imageService.addProductImages).not.toHaveBeenCalled();
        expect(imageService.remove).not.toHaveBeenCalled();
      });

      it('skips the column update when only photos changed', async () => {
        imageService.findByProduct
          .mockResolvedValueOnce([mainImage, secondImage])
          .mockResolvedValueOnce([mainImage]);

        await service.update(
          'product-1',
          { removeImageIds: ['img-2'] },
          'seller-1',
        );

        expect(imageService.remove).toHaveBeenCalledWith('img-2');
        // The main photo survived, so nothing is promoted
        expect(imageService.setCover).not.toHaveBeenCalled();
        expect(productRepository.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('remove', () => {
    it('blocks non-owner delete', async () => {
      jest
        .spyOn(service, 'findById')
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
      jest.spyOn(service, 'findById').mockResolvedValue(product);
      imageService.removeByProduct.mockResolvedValue(undefined);
      productRepository.delete?.mockResolvedValue({ affected: 1 });

      await service.remove(product.id, product.sellerId);

      expect(imageService.removeByProduct).toHaveBeenCalledWith(product.id);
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
      jest.spyOn(service, 'findById').mockResolvedValue(product);
      transactionItemRepository.count?.mockResolvedValue(1);

      await expect(
        service.remove(product.id, product.sellerId),
      ).rejects.toThrow(ConflictException);

      // Critically, the images survive: the old order destroyed them in
      // Cloudinary and only then hit the database rejection
      expect(imageService.removeByProduct).not.toHaveBeenCalled();
      expect(productRepository.delete).not.toHaveBeenCalled();
    });
  });

  describe('markAsSold', () => {
    it('marks the listing sold and drops its cached copies', async () => {
      const product = makeProduct({
        id: 'product-1',
        sellerId: 'seller-1',
        categoryId: 'category-1',
      });
      jest
        .spyOn(service, 'findById')
        .mockResolvedValueOnce(product)
        .mockResolvedValueOnce({ ...product, status: ProductStatus.SOLD });

      const result = await service.markAsSold('product-1', 'seller-1');

      expect(productRepository.update).toHaveBeenCalledWith('product-1', {
        status: ProductStatus.SOLD,
      });
      expect(cacheService.invalidateProductCache).toHaveBeenCalledWith(
        'product-1',
        'seller-1',
        'category-1',
      );
      expect(result.status).toBe(ProductStatus.SOLD);
    });

    it("refuses to mark someone else's listing sold", async () => {
      jest
        .spyOn(service, 'findById')
        .mockResolvedValue(makeProduct({ sellerId: 'seller-1' }));

      await expect(
        service.markAsSold('product-1', 'other-user'),
      ).rejects.toThrow(ForbiddenException);
      expect(productRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('addFavorite', () => {
    beforeEach(() => {
      productRepository.findOne?.mockResolvedValue(makeProduct());
    });

    it('adds the favourite and bumps the count once', async () => {
      entityManager.qb.execute
        .mockResolvedValueOnce({ raw: [{ id: 'fav-1' }] }) // insert
        .mockResolvedValueOnce({ raw: [{ favoriteCount: 3 }] }); // counter

      const result = await service.addFavorite('user-1', 'product-1');

      expect(entityManager.qb.values).toHaveBeenCalledWith({
        userId: 'user-1',
        productId: 'product-1',
      });
      // ON CONFLICT DO NOTHING: a second insert can't hit the unique index
      expect(entityManager.qb.orIgnore).toHaveBeenCalled();
      expect(entityManager.qb.set).toHaveBeenCalledWith({
        favoriteCount: expect.any(Function) as unknown,
      });
      expect(result).toEqual({
        isFavorited: true,
        favoriteCount: 3,
        message: 'Added to favorites',
      });
    });

    it('is a no-op when the product is already favourited', async () => {
      entityManager.qb.execute.mockResolvedValueOnce({ raw: [] });
      entityManager.manager.findOne.mockResolvedValue({ favoriteCount: 4 });

      const result = await service.addFavorite('user-1', 'product-1');

      // Only the insert ran; the counter was read, not moved
      expect(entityManager.qb.execute).toHaveBeenCalledTimes(1);
      expect(entityManager.qb.update).not.toHaveBeenCalled();
      expect(result).toEqual({
        isFavorited: true,
        favoriteCount: 4,
        message: 'Already in favorites',
      });
    });

    it('throws when product is missing', async () => {
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.addFavorite('user-1', 'missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });

    it("refuses the seller's own listing and writes nothing", async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ sellerId: 'seller-1' }),
      );

      await expect(
        service.addFavorite('seller-1', 'product-1'),
      ).rejects.toThrow(
        new BadRequestException("You can't save your own listing"),
      );
      expect(entityManager.qb.execute).not.toHaveBeenCalled();
    });

    it("returns 404 for someone else's hidden listing", async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ status: ProductStatus.HIDDEN, sellerId: 'seller-1' }),
      );

      await expect(service.addFavorite('user-1', 'product-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(productRepository.manager.transaction).not.toHaveBeenCalled();
    });
  });

  describe('removeFavorite', () => {
    beforeEach(() => {
      productRepository.findOne?.mockResolvedValue(makeProduct());
    });

    it('removes the favourite and lowers the count once', async () => {
      entityManager.manager.delete.mockResolvedValue({ affected: 1 });
      entityManager.qb.execute.mockResolvedValueOnce({
        raw: [{ favoriteCount: 1 }],
      });

      const result = await service.removeFavorite('user-1', 'product-1');

      expect(entityManager.manager.delete).toHaveBeenCalledWith(UserFavorite, {
        userId: 'user-1',
        productId: 'product-1',
      });
      expect(entityManager.qb.update).toHaveBeenCalledWith(Product);
      expect(result).toEqual({
        isFavorited: false,
        favoriteCount: 1,
        message: 'Removed from favorites',
      });
    });

    it('is a no-op when the product is not favourited', async () => {
      entityManager.manager.delete.mockResolvedValue({ affected: 0 });
      entityManager.manager.findOne.mockResolvedValue({ favoriteCount: 2 });

      const result = await service.removeFavorite('user-1', 'product-1');

      expect(entityManager.qb.update).not.toHaveBeenCalled();
      expect(result).toEqual({
        isFavorited: false,
        favoriteCount: 2,
        message: 'Not in favorites',
      });
    });

    it('still removes a favourite once the listing is hidden', async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ status: ProductStatus.HIDDEN }),
      );
      entityManager.manager.delete.mockResolvedValue({ affected: 1 });
      entityManager.qb.execute.mockResolvedValueOnce({
        raw: [{ favoriteCount: 0 }],
      });

      await expect(
        service.removeFavorite('user-1', 'product-1'),
      ).resolves.toEqual(
        expect.objectContaining({ message: 'Removed from favorites' }),
      );
    });

    it("returns 404 for someone else's hidden listing they never favourited", async () => {
      productRepository.findOne?.mockResolvedValue(
        makeProduct({ status: ProductStatus.HIDDEN, sellerId: 'seller-1' }),
      );
      entityManager.manager.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.removeFavorite('user-1', 'product-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws when product is missing', async () => {
      productRepository.findOne?.mockResolvedValue(null);

      await expect(service.removeFavorite('user-1', 'missing')).rejects.toThrow(
        new NotFoundException('Product with ID missing not found'),
      );
    });
  });

  describe('toggleFavorite', () => {
    it('removes the favourite when there is one', async () => {
      userFavoriteRepository.exists?.mockResolvedValue(true);
      const remove = jest.spyOn(service, 'removeFavorite').mockResolvedValue({
        isFavorited: false,
        favoriteCount: 3,
        message: 'Removed from favorites',
      });

      const result = await service.toggleFavorite('user-1', 'product-1');

      expect(remove).toHaveBeenCalledWith('user-1', 'product-1');
      expect(result.isFavorited).toBe(false);
    });

    it('adds the favourite when there is none', async () => {
      userFavoriteRepository.exists?.mockResolvedValue(false);
      const add = jest.spyOn(service, 'addFavorite').mockResolvedValue({
        isFavorited: true,
        favoriteCount: 4,
        message: 'Added to favorites',
      });

      const result = await service.toggleFavorite('user-1', 'product-1');

      expect(add).toHaveBeenCalledWith('user-1', 'product-1');
      expect(result.isFavorited).toBe(true);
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

    it('clearAllFavorites removes the favourites and lowers those counts', async () => {
      entityManager.qb.execute
        .mockResolvedValueOnce({
          raw: [{ productId: 'p1' }, { productId: 'p2' }],
        })
        .mockResolvedValueOnce({ raw: [] });

      const result = await service.clearAllFavorites('user-1');

      expect(entityManager.qb.delete).toHaveBeenCalled();
      expect(entityManager.qb.where).toHaveBeenNthCalledWith(1, {
        userId: 'user-1',
      });
      // Exactly the products whose favourite was deleted lose one
      expect(entityManager.qb.update).toHaveBeenCalledWith(Product);
      expect(entityManager.qb.where).toHaveBeenNthCalledWith(2, {
        id: In(['p1', 'p2']),
      });
      expect(result).toEqual({
        message: 'All favorites cleared',
        count: 2,
      });
    });

    it('clearAllFavorites leaves counts alone when there was nothing to clear', async () => {
      entityManager.qb.execute.mockResolvedValueOnce({ raw: [] });

      const result = await service.clearAllFavorites('user-1');

      expect(entityManager.qb.update).not.toHaveBeenCalled();
      expect(result.count).toBe(0);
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

      expect(cacheService.getCachedSellerProducts).toHaveBeenCalledWith(
        'seller-1',
        'public',
      );
      expect(productRepository.find).not.toHaveBeenCalled();
      expect(result).toEqual(cached);
    });

    it('lists only active, reserved and sold listings on the public seller page', async () => {
      const products = [makeProduct({ id: 'product-1', sellerId: 'seller-1' })];
      const image = makeImage();
      cacheService.getCachedSellerProducts.mockResolvedValue(null);
      productRepository.find?.mockResolvedValue(products);
      imageService.findCoversByProducts.mockResolvedValue(
        new Map([['product-1', image]]),
      );

      const result = await service.getSellerProducts('seller-1');

      expect(productRepository.find).toHaveBeenCalledWith({
        where: {
          sellerId: 'seller-1',
          status: In([
            ProductStatus.ACTIVE,
            ProductStatus.RESERVED,
            ProductStatus.SOLD,
          ]),
        },
        relations: ['category'],
        order: { createdAt: 'DESC' },
      });
      expect(cacheService.cacheSellerProducts).toHaveBeenCalledWith(
        'seller-1',
        expect.any(Array),
        'public',
      );
      expect(result[0]).toEqual(expect.objectContaining({ images: [image] }));
    });

    it("lists every status of the seller's own products, cached separately", async () => {
      cacheService.getCachedSellerProducts.mockResolvedValue(null);
      productRepository.find?.mockResolvedValue([
        makeProduct({ status: ProductStatus.HIDDEN }),
      ]);

      const result = await service.getMyProducts('seller-1');

      expect(cacheService.getCachedSellerProducts).toHaveBeenCalledWith(
        'seller-1',
        'owner',
      );
      expect(productRepository.find).toHaveBeenCalledWith({
        where: { sellerId: 'seller-1' },
        relations: ['category'],
        order: { createdAt: 'DESC' },
      });
      expect(cacheService.cacheSellerProducts).toHaveBeenCalledWith(
        'seller-1',
        expect.any(Array),
        'owner',
      );
      expect(result[0].status).toBe(ProductStatus.HIDDEN);
    });
  });
});
