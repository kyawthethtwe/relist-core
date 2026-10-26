import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { Image } from './entities/image.entity';

// Product photos. There are no image routes: photos are added and removed
// through the product endpoints, which check ownership before calling here.
@Injectable()
export class ImagesService {
  constructor(
    @InjectRepository(Image)
    private readonly imageRepository: Repository<Image>,
    private readonly cloudinaryService: CloudinaryService,
  ) {}

  // Uploads the files in parallel and appends them after the product's
  // existing photos. The first one becomes the cover if there is none yet.
  async addProductImages(
    productId: string,
    files: Express.Multer.File[],
  ): Promise<Image[]> {
    if (!files || files.length === 0) {
      return [];
    }

    const existingImages = await this.findByProduct(productId);
    const hasMainImage = existingImages.some((img) => img.isMain);

    try {
      const uploadResults = await this.cloudinaryService.uploadMultipleImages(
        files,
        { folder: `products/${productId}` },
      );

      const imageEntities = uploadResults.map((result, index) =>
        this.imageRepository.create({
          url: result.secure_url,
          publicId: result.public_id,
          isMain: index === 0 && !hasMainImage,
          order: existingImages.length + index,
          productId,
        }),
      );

      return this.imageRepository.save(imageEntities);
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error occurred';
      throw new BadRequestException(`Failed to upload images: ${errorMessage}`);
    }
  }

  // A product's photos, cover first
  async findByProduct(productId: string): Promise<Image[]> {
    return this.imageRepository.find({
      where: { productId },
      order: {
        isMain: 'DESC',
        order: 'ASC',
      },
    });
  }

  // The cover of each product, in one query, for listing grids that show
  // a single photo per card. A product without a cover falls back to its
  // first photo; one without photos is missing from the map.
  async findCoversByProducts(
    productIds: string[],
  ): Promise<Map<string, Image>> {
    if (!productIds.length) {
      return new Map<string, Image>();
    }

    const covers = await this.imageRepository
      .createQueryBuilder('image')
      .distinctOn(['image.productId'])
      .where('image.productId IN (:...productIds)', { productIds })
      .orderBy('image.productId')
      .addOrderBy('image.isMain', 'DESC')
      .addOrderBy('image.order', 'ASC')
      .getMany();

    return new Map(covers.map((image) => [image.productId, image]));
  }

  async findOne(id: string): Promise<Image> {
    const image = await this.imageRepository.findOne({ where: { id } });

    if (!image) {
      throw new NotFoundException(`Image with ID "${id}" not found`);
    }

    return image;
  }

  // Makes this photo its product's cover, and no other
  async setCover(id: string): Promise<Image> {
    const image = await this.findOne(id);
    await this.imageRepository.update(
      { productId: image.productId, isMain: true },
      { isMain: false },
    );
    image.isMain = true;
    return this.imageRepository.save(image);
  }

  // Deletes every photo of a product, used when the product is deleted
  async removeByProduct(productId: string): Promise<void> {
    const images = await this.imageRepository.find({ where: { productId } });

    for (const image of images) {
      if (image.publicId) {
        await this.cloudinaryService.deleteImage(image.publicId);
      }
    }
    await this.imageRepository.delete({ productId });
  }

  // Deletes the photo from Cloudinary and the database
  async remove(id: string): Promise<void> {
    const image = await this.findOne(id);

    if (image.publicId) {
      await this.cloudinaryService.deleteImage(image.publicId);
    }

    await this.imageRepository.remove(image);
  }
}
