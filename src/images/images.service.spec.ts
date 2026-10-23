import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { Product } from '../products/entities/product.entity';
import { UpdateImageDto } from './dto/update-image.dto';
import { Image, ImageType } from './entities/image.entity';
import { ImagesService } from './images.service';

describe('ImagesService', () => {
  let service: ImagesService;
  let imageRepositoryMock: Record<
    'find' | 'findOne' | 'create' | 'save' | 'update' | 'delete' | 'remove',
    jest.Mock
  >;

  beforeEach(async () => {
    imageRepositoryMock = {
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      remove: jest.fn(),
    };

    const cloudinaryServiceMock = {
      uploadImage: jest.fn(),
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
          provide: getRepositoryToken(Product),
          useValue: { findOne: jest.fn() },
        },
        {
          provide: CloudinaryService,
          useValue: cloudinaryServiceMock,
        },
      ],
    }).compile();

    service = module.get<ImagesService>(ImagesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('update', () => {
    const storedImage = (): Image =>
      ({
        id: 'img-1',
        url: 'https://res.cloudinary.com/demo/1.jpg',
        isMain: false,
        order: 2,
        type: ImageType.PRODUCT,
        entityId: 'own-product',
        entityType: 'product',
        productId: 'own-product',
      }) as Image;

    it('changes display metadata only, even when handed owner fields', async () => {
      imageRepositoryMock.findOne.mockResolvedValue(storedImage());
      imageRepositoryMock.save.mockImplementation((image: Image) =>
        Promise.resolve(image),
      );

      const saved = await service.update('img-1', {
        alt: 'Front view',
        order: 0,
        entityId: 'victim-product',
        entityType: 'category',
        type: ImageType.CATEGORY,
      } as UpdateImageDto);

      expect(saved).toMatchObject({
        alt: 'Front view',
        order: 0,
        entityId: 'own-product',
        entityType: 'product',
        type: ImageType.PRODUCT,
        productId: 'own-product',
      });
    });

    it('unsets the previous main image of the same entity', async () => {
      imageRepositoryMock.findOne.mockResolvedValue(storedImage());
      imageRepositoryMock.save.mockImplementation((image: Image) =>
        Promise.resolve(image),
      );

      await service.update('img-1', { isMain: true });

      expect(imageRepositoryMock.update).toHaveBeenCalledWith(
        { entityId: 'own-product', entityType: 'product', isMain: true },
        { isMain: false },
      );
      expect(imageRepositoryMock.save).toHaveBeenCalledWith(
        expect.objectContaining({ isMain: true }),
      );
    });
  });
});
