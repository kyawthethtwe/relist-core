import { ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { UserRole } from '../users/entities/user/user.entity';
import { UpdateImageDto } from './dto/update-image.dto';
import { ImagesController } from './images.controller';
import { ImagesService } from './images.service';

describe('ImagesController', () => {
  let controller: ImagesController;
  let imagesService: {
    findOne: jest.Mock;
    update: jest.Mock;
    assertCanManageEntityImages: jest.Mock;
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ImagesController],
      providers: [
        {
          provide: ImagesService,
          useValue: {
            create: jest.fn(),
            addMultipleImages: jest.fn(),
            findAll: jest.fn(),
            findOne: jest.fn(),
            update: jest.fn(),
            remove: jest.fn(),
            removeByEntity: jest.fn(),
            assertCanManageEntityImages: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get<ImagesController>(ImagesController);
    imagesService = module.get(ImagesService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('update', () => {
    // Same options as the global pipe in main.ts
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const owner = { id: 'seller-1', role: UserRole.USER };

    it('cannot move an image onto another listing', async () => {
      imagesService.findOne.mockResolvedValue({
        id: 'img-1',
        entityType: 'product',
        entityId: 'own-product',
      });
      const body = (await pipe.transform(
        {
          entityId: 'victim-product',
          entityType: 'product',
          type: 'category',
          isMain: true,
          alt: 'Front view',
        },
        { type: 'body', metatype: UpdateImageDto },
      )) as UpdateImageDto;

      await controller.update('img-1', body, {
        user: owner,
      } as unknown as Parameters<ImagesController['update']>[2]);

      // Ownership is checked against the image's current listing...
      expect(imagesService.assertCanManageEntityImages).toHaveBeenCalledWith(
        owner,
        'product',
        'own-product',
      );
      // ...and nothing that names a different owner reaches the service
      expect(imagesService.update).toHaveBeenCalledWith('img-1', {
        isMain: true,
        alt: 'Front view',
      });
    });
  });
});
