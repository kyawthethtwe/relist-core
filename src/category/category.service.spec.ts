import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ImagesService } from '../images/images.service';
import { Product } from '../products/entities/product.entity';
import { Category } from './entities/category.entity';
import { CategoryService } from './category.service';

describe('CategoryService', () => {
  let service: CategoryService;
  let categoryRepositoryMock: {
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    remove: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let productRepositoryMock: { count: jest.Mock };
  let imagesServiceMock: {
    create: jest.Mock;
    findByEntity: jest.Mock;
    findByEntities: jest.Mock;
    removeByEntity: jest.Mock;
  };

  const categoryId = '6f1c2a54-1f0e-4a8e-9c1b-2d4a6b8c0e11';
  const makeCategory = (overrides: Partial<Category> = {}): Category =>
    ({
      id: categoryId,
      name: 'Electronics',
      slug: 'electronics',
      description: 'Gadgets',
      ...overrides,
    }) as Category;

  beforeEach(async () => {
    categoryRepositoryMock = {
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      remove: jest.fn(),
      createQueryBuilder: jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getCount: jest.fn().mockResolvedValue(0),
      })),
    };

    productRepositoryMock = {
      count: jest.fn().mockResolvedValue(0),
    };

    imagesServiceMock = {
      create: jest.fn(),
      findByEntity: jest.fn(),
      findByEntities: jest.fn().mockResolvedValue(new Map()),
      removeByEntity: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CategoryService,
        {
          provide: getRepositoryToken(Category),
          useValue: categoryRepositoryMock,
        },
        {
          provide: getRepositoryToken(Product),
          useValue: productRepositoryMock,
        },
        {
          provide: ImagesService,
          useValue: imagesServiceMock,
        },
      ],
    }).compile();

    service = module.get<CategoryService>(CategoryService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findOne', () => {
    // It used to load every product in the category, hidden ones included,
    // on the public GET /category/:id and on every product create
    it('looks a category up by id without loading its products', async () => {
      categoryRepositoryMock.findOne.mockResolvedValue(makeCategory());

      await expect(service.findOne(categoryId)).resolves.toEqual(
        makeCategory(),
      );
      expect(categoryRepositoryMock.findOne).toHaveBeenCalledWith({
        where: { id: categoryId },
      });
    });

    it('looks a category up by slug', async () => {
      categoryRepositoryMock.findOne.mockResolvedValue(makeCategory());

      await service.findOne('electronics');

      expect(categoryRepositoryMock.findOne).toHaveBeenCalledWith({
        where: { slug: 'electronics' },
      });
    });

    it('throws when the category does not exist', async () => {
      categoryRepositoryMock.findOne.mockResolvedValue(null);

      await expect(service.findOne('missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('remove', () => {
    beforeEach(() => {
      categoryRepositoryMock.findOne.mockResolvedValue(makeCategory());
    });

    it('refuses with 409 while products still use the category', async () => {
      productRepositoryMock.count.mockResolvedValue(3);

      await expect(service.remove(categoryId)).rejects.toThrow(
        ConflictException,
      );
      expect(productRepositoryMock.count).toHaveBeenCalledWith({
        where: { categoryId },
      });
      expect(categoryRepositoryMock.remove).not.toHaveBeenCalled();
      expect(imagesServiceMock.removeByEntity).not.toHaveBeenCalled();
    });

    it('deletes an empty category and its images', async () => {
      await expect(service.remove(categoryId)).resolves.toBe(
        'Category has been deleted successfully',
      );
      expect(categoryRepositoryMock.remove).toHaveBeenCalledWith(
        makeCategory(),
      );
      expect(imagesServiceMock.removeByEntity).toHaveBeenCalledWith(
        categoryId,
        'category',
      );
    });
  });
});
