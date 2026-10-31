import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { Image } from './entities/image.entity';
import { ImagesService } from './images.service';

describe('ImagesService', () => {
  let service: ImagesService;
  let imageRepositoryMock: Record<
    | 'find'
    | 'findOne'
    | 'create'
    | 'save'
    | 'update'
    | 'delete'
    | 'remove'
    | 'createQueryBuilder',
    jest.Mock
  >;
  let cloudinaryServiceMock: Record<
    'uploadMultipleImages' | 'deleteImage',
    jest.Mock
  >;

  const productId = 'product-1';
  const storedImage = (overrides: Partial<Image> = {}): Image =>
    ({
      id: 'img-1',
      url: 'https://res.cloudinary.com/demo/1.jpg',
      publicId: 'products/product-1/1',
      isMain: false,
      order: 0,
      productId,
      ...overrides,
    }) as Image;
  const upload = (n: number) => ({
    secure_url: `https://res.cloudinary.com/demo/new-${n}.jpg`,
    public_id: `products/product-1/new-${n}`,
  });
  const files = [{}, {}] as Express.Multer.File[];

  beforeEach(async () => {
    imageRepositoryMock = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      create: jest.fn((image: Partial<Image>) => image),
      save: jest.fn((image: unknown) => Promise.resolve(image)),
      update: jest.fn(),
      delete: jest.fn(),
      remove: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
    cloudinaryServiceMock = {
      uploadMultipleImages: jest.fn(),
      deleteImage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ImagesService,
        {
          provide: getRepositoryToken(Image),
          useValue: imageRepositoryMock,
        },
        {
          provide: CloudinaryService,
          useValue: cloudinaryServiceMock,
        },
      ],
    }).compile();

    service = module.get<ImagesService>(ImagesService);
  });

  describe('addProductImages', () => {
    it('makes the first photo the cover of a product without one', async () => {
      cloudinaryServiceMock.uploadMultipleImages.mockResolvedValue([
        upload(1),
        upload(2),
      ]);

      const saved = await service.addProductImages(productId, files);

      expect(cloudinaryServiceMock.uploadMultipleImages).toHaveBeenCalledWith(
        files,
        { folder: 'products/product-1' },
      );
      expect(saved).toEqual([
        expect.objectContaining({ isMain: true, order: 0, productId }),
        expect.objectContaining({ isMain: false, order: 1, productId }),
      ]);
    });

    it('appends after the existing photos and keeps their cover', async () => {
      imageRepositoryMock.find.mockResolvedValue([
        storedImage({ isMain: true }),
        storedImage({ id: 'img-2', order: 1 }),
      ]);
      cloudinaryServiceMock.uploadMultipleImages.mockResolvedValue([upload(1)]);

      const saved = await service.addProductImages(productId, [files[0]]);

      expect(saved).toEqual([
        expect.objectContaining({ isMain: false, order: 2 }),
      ]);
    });

    it('saves nothing when the upload fails', async () => {
      cloudinaryServiceMock.uploadMultipleImages.mockRejectedValue(
        new Error('Cloudinary down'),
      );

      await expect(service.addProductImages(productId, files)).rejects.toThrow(
        BadRequestException,
      );
      expect(imageRepositoryMock.save).not.toHaveBeenCalled();
    });
  });

  describe('findCoversByProducts', () => {
    it('loads one photo per product, the cover first', async () => {
      const cover = storedImage({ isMain: true });
      const qb = {
        distinctOn: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([cover]),
      };
      imageRepositoryMock.createQueryBuilder.mockReturnValue(qb);

      const covers = await service.findCoversByProducts([productId, 'other']);

      expect(qb.distinctOn).toHaveBeenCalledWith(['image.productId']);
      expect(qb.addOrderBy).toHaveBeenNthCalledWith(1, 'image.isMain', 'DESC');
      expect(qb.addOrderBy).toHaveBeenNthCalledWith(2, 'image.order', 'ASC');
      expect(covers.get(productId)).toBe(cover);
      expect(covers.has('other')).toBe(false);
    });

    it('skips the query for an empty page', async () => {
      await expect(service.findCoversByProducts([])).resolves.toEqual(
        new Map(),
      );
      expect(imageRepositoryMock.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('setCover', () => {
    it("unsets the product's previous cover", async () => {
      imageRepositoryMock.findOne.mockResolvedValue(storedImage());

      const saved = await service.setCover('img-1');

      expect(imageRepositoryMock.update).toHaveBeenCalledWith(
        { productId, isMain: true },
        { isMain: false },
      );
      expect(saved).toMatchObject({ id: 'img-1', isMain: true });
    });
  });

  describe('removeByProduct', () => {
    it('deletes the files from Cloudinary and the rows', async () => {
      imageRepositoryMock.find.mockResolvedValue([
        storedImage(),
        storedImage({ id: 'img-2', publicId: null as unknown as string }),
      ]);

      await service.removeByProduct(productId);

      expect(cloudinaryServiceMock.deleteImage).toHaveBeenCalledTimes(1);
      expect(cloudinaryServiceMock.deleteImage).toHaveBeenCalledWith(
        'products/product-1/1',
      );
      expect(imageRepositoryMock.delete).toHaveBeenCalledWith({ productId });
    });
  });
});
