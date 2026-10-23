import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { User, UserRole } from '../users/entities/user/user.entity';
import { CreateProductDto } from './dto/create-product.dto';
import { ProductQueryDto } from './dto/product-query.dto';
import { ProductSearchDto } from './dto/product-search.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import {
  Product,
  ProductCondition,
  ProductStatus,
} from './entities/product.entity';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

const makeProduct = (overrides: Partial<Product> = {}): Product =>
  ({
    id: 'product-1',
    title: 'Product',
    description: 'Description',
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

describe('ProductsController', () => {
  let controller: ProductsController;
  let productsService: {
    create: jest.Mock;
    findAll: jest.Mock;
    advancedSearch: jest.Mock;
    getFeaturedProducts: jest.Mock;
    getSellerProducts: jest.Mock;
    getMyProducts: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    markAsSold: jest.Mock;
    addFavorite: jest.Mock;
    removeFavorite: jest.Mock;
    toggleFavorite: jest.Mock;
    getUserFavorites: jest.Mock;
    getFavoriteCount: jest.Mock;
    clearAllFavorites: jest.Mock;
    remove: jest.Mock;
    findNearby: jest.Mock;
  };

  beforeEach(async () => {
    productsService = {
      create: jest.fn(),
      findAll: jest.fn(),
      advancedSearch: jest.fn(),
      getFeaturedProducts: jest.fn(),
      getSellerProducts: jest.fn(),
      getMyProducts: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      markAsSold: jest.fn(),
      addFavorite: jest.fn(),
      removeFavorite: jest.fn(),
      toggleFavorite: jest.fn(),
      getUserFavorites: jest.fn(),
      getFavoriteCount: jest.fn(),
      clearAllFavorites: jest.fn(),
      remove: jest.fn(),
      findNearby: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProductsController],
      providers: [
        {
          provide: ProductsService,
          useValue: productsService,
        },
      ],
    }).compile();

    controller = module.get<ProductsController>(ProductsController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('create delegates with seller id and files', async () => {
    const dto: CreateProductDto = {
      title: 'Keyboard',
      description: 'Used keyboard',
      price: 100,
      condition: ProductCondition.GOOD,
      categoryId: 'category-1',
    };
    const files = [{ originalname: 'a.jpg' }] as Express.Multer.File[];
    const req = { user: { id: 'seller-1' } as User };

    await controller.create(dto, files, req as never);

    expect(productsService.create).toHaveBeenCalledWith(dto, 'seller-1', files);
  });

  it('findAll attaches userId when request has authenticated user', async () => {
    const queryDto: ProductQueryDto = {
      page: 1,
      limit: 20,
      search: 'keyboard',
    };
    const req = { user: { id: 'user-1' } as User };

    await controller.findAll(queryDto, req as never);

    expect(productsService.findAll).toHaveBeenCalledWith({
      ...queryDto,
      status: ProductStatus.ACTIVE,
      userId: 'user-1',
    });
  });

  it('findAll does not attach userId for anonymous request', async () => {
    const queryDto: ProductQueryDto = {
      page: 1,
      limit: 20,
      search: 'keyboard',
    };

    await controller.findAll(queryDto, undefined);

    expect(productsService.findAll).toHaveBeenCalledWith({
      ...queryDto,
      status: ProductStatus.ACTIVE,
    });
  });

  // ?status=hidden used to list every seller's hidden listings
  it.each([
    ProductStatus.HIDDEN,
    ProductStatus.PENDING_REVIEW,
    ProductStatus.EXPIRED,
    ProductStatus.SOLD,
  ])('findAll lists active products even when asked for %s', async (status) => {
    const queryDto = { page: 1, limit: 20, status } as ProductQueryDto;

    await controller.findAll(queryDto, {
      user: { id: 'user-1' } as User,
    } as never);

    expect(productsService.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ status: ProductStatus.ACTIVE }),
    );
  });

  it('search delegates to advancedSearch', async () => {
    const dto: ProductSearchDto = { query: 'keyboard', page: 1, limit: 10 };

    await controller.search(dto);

    expect(productsService.advancedSearch).toHaveBeenCalledWith(dto);
  });

  it('getFeatured parses limit and delegates', async () => {
    await controller.getFeatured('8');
    expect(productsService.getFeaturedProducts).toHaveBeenCalledWith(8);
  });

  it('getFeatured uses default limit when missing', async () => {
    await controller.getFeatured(undefined);
    expect(productsService.getFeaturedProducts).toHaveBeenCalledWith(10);
  });

  // limit=0 used to return every product, and -1 or NaN failed with a 500
  it.each([
    ['0', 1],
    ['-1', 1],
    ['51', 50],
    ['1000', 50],
    ['abc', 10],
    ['', 10],
  ])('getFeatured clamps limit=%p to %p', async (limit, expected) => {
    await controller.getFeatured(limit);
    expect(productsService.getFeaturedProducts).toHaveBeenCalledWith(expected);
  });

  it("getMyProducts lists the current user's own products", async () => {
    const req = { user: { id: 'seller-1' } as User };

    await controller.getMyProducts(req as never);
    expect(productsService.getMyProducts).toHaveBeenCalledWith('seller-1');
    expect(productsService.getSellerProducts).not.toHaveBeenCalled();
  });

  it('getProductStatistics aggregates totals by product status and metrics', async () => {
    productsService.getMyProducts.mockResolvedValue([
      makeProduct({
        id: 'p1',
        status: ProductStatus.ACTIVE,
        viewCount: 3,
        favoriteCount: 1,
      }),
      makeProduct({
        id: 'p2',
        status: ProductStatus.SOLD,
        viewCount: 7,
        favoriteCount: 4,
      }),
    ]);

    const result = await controller.getProductStatistics({
      user: { id: 'seller-1' } as User,
    } as never);

    expect(result).toEqual({
      totalProducts: 2,
      activeProducts: 1,
      soldProducts: 1,
      totalViews: 10,
      totalFavorites: 5,
    });
  });

  it('getSellerProducts delegates by seller id', async () => {
    await controller.getSellerProducts('seller-1');
    expect(productsService.getSellerProducts).toHaveBeenCalledWith('seller-1');
  });

  it('findOne passes the signed-in user so the service can check visibility', async () => {
    const user = { id: 'user-1', role: UserRole.USER } as User;

    await controller.findOne('product-1', { user } as never);
    expect(productsService.findOne).toHaveBeenCalledWith('product-1', user);
  });

  it('findOne works for anonymous requests', async () => {
    await controller.findOne('product-1', {} as never);
    expect(productsService.findOne).toHaveBeenCalledWith(
      'product-1',
      undefined,
    );
  });

  it('update delegates with seller context and isAdmin false', async () => {
    const dto: UpdateProductDto = { title: 'Updated' };
    const files = [{ originalname: 'a.jpg' }] as Express.Multer.File[];
    const req = { user: { id: 'seller-1' } as User };

    await controller.update('product-1', dto, files, req as never);

    expect(productsService.update).toHaveBeenCalledWith(
      'product-1',
      dto,
      'seller-1',
      false,
      files,
    );
  });

  it('markAsSold delegates with product id and seller id', async () => {
    const req = { user: { id: 'seller-1' } as User };

    await controller.markAsSold('product-1', req as never);
    expect(productsService.markAsSold).toHaveBeenCalledWith(
      'product-1',
      'seller-1',
    );
  });

  it('addFavorite delegates with user id and product id', async () => {
    const req = { user: { id: 'user-1' } as User };
    const response = {
      isFavorited: true,
      favoriteCount: 3,
      message: 'Added to favorites',
    };
    productsService.addFavorite.mockResolvedValue(response);

    await expect(
      controller.addFavorite('product-1', req as never),
    ).resolves.toEqual(response);
    expect(productsService.addFavorite).toHaveBeenCalledWith(
      'user-1',
      'product-1',
    );
  });

  it('removeFavorite delegates with user id and product id', async () => {
    const req = { user: { id: 'user-1' } as User };

    await controller.removeFavorite('product-1', req as never);
    expect(productsService.removeFavorite).toHaveBeenCalledWith(
      'user-1',
      'product-1',
    );
  });

  it('toggleFavorite delegates with user id and product id', async () => {
    const req = { user: { id: 'user-1' } as User };

    await controller.toggleFavorite('product-1', req as never);
    expect(productsService.toggleFavorite).toHaveBeenCalledWith(
      'user-1',
      'product-1',
    );
  });

  it('getMyFavorites delegates with user id and query dto', async () => {
    const queryDto: ProductQueryDto = { page: 1, limit: 10 };
    const req = { user: { id: 'user-1' } as User };

    await controller.getMyFavorites(queryDto, req as never);
    expect(productsService.getUserFavorites).toHaveBeenCalledWith(
      'user-1',
      queryDto,
    );
  });

  it('getFavoriteCount wraps service result in count object', async () => {
    productsService.getFavoriteCount.mockResolvedValue(7);

    const result = await controller.getFavoriteCount({
      user: { id: 'user-1' } as User,
    } as never);

    expect(result).toEqual({ count: 7 });
  });

  it('clearAllFavorites delegates with user id', async () => {
    const req = { user: { id: 'user-1' } as User };

    await controller.clearAllFavorites(req as never);
    expect(productsService.clearAllFavorites).toHaveBeenCalledWith('user-1');
  });

  it('getNearbyProducts parses coordinates and delegates to findNearby', async () => {
    await controller.getNearbyProducts('13.7', '100.5', '10', '15');

    expect(productsService.findNearby).toHaveBeenCalledWith(
      13.7,
      100.5,
      10,
      15,
    );
  });

  it('getNearbyProducts rejects missing or invalid coordinates', async () => {
    await expect(
      controller.getNearbyProducts('not-a-number', '100.5'),
    ).rejects.toThrow(BadRequestException);
    expect(productsService.findNearby).not.toHaveBeenCalled();
  });

  it('remove delegates with product id and current user id', async () => {
    const req = { user: { id: 'seller-1' } as User };

    await controller.remove('product-1', req as never);
    expect(productsService.remove).toHaveBeenCalledWith(
      'product-1',
      'seller-1',
    );
  });
});

describe('ProductQueryDto', () => {
  // Same options as the global pipe in main.ts
  const pipe = new ValidationPipe({ whitelist: true, transform: true });

  it('drops a status filter instead of passing it on', async () => {
    const dto = (await pipe.transform(
      { status: 'hidden', page: '2' },
      { type: 'query', metatype: ProductQueryDto },
    )) as ProductQueryDto;

    expect(dto).not.toHaveProperty('status');
    expect(dto.page).toBe(2);
  });
});

describe('UpdateProductDto', () => {
  // Same options as the global pipe in main.ts
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const validate = (body: Record<string, unknown>) =>
    pipe.transform(body, {
      type: 'body',
      metatype: UpdateProductDto,
    }) as Promise<UpdateProductDto>;
  const imageId = '6f1c2a54-1f0e-4a8e-9c1b-2d4a6b8c0e11';

  it('reads a single multipart removeImageIds value as a list', async () => {
    await expect(validate({ removeImageIds: imageId })).resolves.toMatchObject({
      removeImageIds: [imageId],
    });
  });

  it('keeps repeated removeImageIds values', async () => {
    const other = '0b9e3f2a-7c4d-4e1f-8a2b-3c5d7e9f1a2b';
    await expect(
      validate({ removeImageIds: [imageId, other] }),
    ).resolves.toMatchObject({ removeImageIds: [imageId, other] });
  });

  it('rejects removeImageIds that are not image ids', async () => {
    await expect(
      validate({ removeImageIds: 'not-an-id' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
