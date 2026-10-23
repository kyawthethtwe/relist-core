import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ImageType } from '../images/entities/image.entity';
import { ImagesService } from '../images/images.service';
import { Product } from '../products/entities/product.entity';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { Category } from './entities/category.entity';

@Injectable()
export class CategoryService {
  constructor(
    @InjectRepository(Category)
    private categoryRepository: Repository<Category>,
    // Read-only: deleting a category has to know whether listings use it
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    private readonly imagesService: ImagesService,
  ) {}

  // create a new category with optional image
  async create(
    createCategoryDto: CreateCategoryDto,
    imageFile?: Express.Multer.File,
  ): Promise<Category> {
    const slug = await this.generateUniqueSlug(createCategoryDto.name);

    // Create and save the category first
    const category = this.categoryRepository.create({
      ...createCategoryDto,
      slug,
    });
    const savedCategory = await this.categoryRepository.save(category);

    // If image is provided, upload it
    if (imageFile) {
      try {
        await this.imagesService.create(imageFile, {
          type: ImageType.CATEGORY,
          entityId: savedCategory.id,
          entityType: 'category',
          isMain: true, // First image is always main
        });
      } catch (error) {
        // Log error but don't fail category creation
        console.error('Failed to upload category image:', error);
        // Optionally, you could throw an error here if image upload is critical
      }
    }

    return savedCategory;
  }

  // find all categories
  async findAll(): Promise<Category[]> {
    const categories = await this.categoryRepository.find();
    const normalizedCategories = await Promise.all(
      categories.map((category) => this.ensureSlug(category)),
    );
    // Batch-fetch images to avoid one query per category
    const imagesByCategoryId = await this.imagesService.findByEntities(
      normalizedCategories.map((category) => category.id),
      'category',
    );
    return normalizedCategories.map((category) => ({
      ...category,
      images: imagesByCategoryId.get(category.id) || [],
    }));
  }

  // find a category by ID or slug. Its products are not loaded: that was
  // every listing in the category, hidden ones included, on a public route
  // and on every product create.
  async findOne(id: number | string): Promise<Category> {
    const lookupValue = id.toString();
    const category = await this.categoryRepository.findOne({
      where: this.isUuid(lookupValue)
        ? { id: lookupValue }
        : { slug: lookupValue },
    });

    if (!category) {
      throw new NotFoundException(`Category "${id}" not found`);
    }

    return this.ensureSlug(category);
  }

  // update a category by ID
  async update(
    id: number | string,
    updateCategoryDto: UpdateCategoryDto,
  ): Promise<Category> {
    const category = await this.findOne(id);
    let nextSlug = category.slug;
    if (updateCategoryDto.name && updateCategoryDto.name !== category.name) {
      nextSlug = await this.generateUniqueSlug(
        updateCategoryDto.name,
        category.id,
      );
    }

    // Update properties from DTO
    Object.assign(category, {
      ...updateCategoryDto,
      id: category.id,
      slug: nextSlug,
    });

    return this.categoryRepository.save(category);
  }

  // remove a category by ID
  async remove(id: number | string): Promise<string> {
    const category = await this.findOne(id);

    // Listings reference the category, so it can't go while any remain
    const productCount = await this.productRepository.count({
      where: { categoryId: category.id },
    });
    if (productCount > 0) {
      throw new ConflictException(
        `Cannot delete category with ID "${id}" because it has associated products`,
      );
    }

    await this.categoryRepository.remove(category);
    await this.imagesService.removeByEntity(category.id, 'category');
    return `Category has been deleted successfully`;
  }

  // Upload a single image for a category
  // async uploadImage(
  //   categoryId: string,
  //   file: Express.Multer.File,
  //   isMain: boolean = false,
  // ) {
  //   if (!file) {
  //     throw new NotFoundException('No file uploaded');
  //   }
  //   const category = await this.findOne(categoryId);

  //   return this.imagesService.create(file, {
  //     type: ImageType.CATEGORY,
  //     entityId: category.id,
  //     entityType: 'category',
  //     isMain,
  //   });
  // }

  // Upload multiple images for a category
  // async uploadMultipleImages(categoryId: string, files: Express.Multer.File[]) {
  //   const category = await this.findOne(categoryId);

  //   return this.imagesService.addMultipleImages(files, {
  //     type: ImageType.CATEGORY,
  //     entityId: category.id,
  //     entityType: 'category',
  //   });
  // }

  // Get all images for a category
  async getImages(categoryId: string) {
    const category = await this.findOne(categoryId);
    return this.imagesService.findByEntity(category.id, 'category');
  }

  private toSlug(value: string): string {
    const slug = value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'category';
  }

  private async generateUniqueSlug(
    categoryName: string,
    excludeId?: string,
  ): Promise<string> {
    const baseSlug = this.toSlug(categoryName);
    let candidate = baseSlug;
    let suffix = 2;

    while (await this.isSlugTaken(candidate, excludeId)) {
      candidate = `${baseSlug}-${suffix}`;
      suffix += 1;
    }

    return candidate;
  }

  private async isSlugTaken(
    slug: string,
    excludeId?: string,
  ): Promise<boolean> {
    const queryBuilder = this.categoryRepository
      .createQueryBuilder('category')
      .where('category.slug = :slug', { slug });

    if (excludeId) {
      queryBuilder.andWhere('category.id != :excludeId', { excludeId });
    }

    const count = await queryBuilder.getCount();
    return count > 0;
  }

  private async ensureSlug(category: Category): Promise<Category> {
    if (category.slug) {
      return category;
    }

    category.slug = await this.generateUniqueSlug(category.name, category.id);
    return this.categoryRepository.save(category);
  }

  private isUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  // Delete an image from a category
  // async deleteImage(categoryId: string, imageId: string) {
  //   const category = await this.findOne(categoryId);
  //   const images = await this.imagesService.findByEntity(
  //     category.id,
  //     'category',
  //   );

  //   const image = images.find((img) => img.id === imageId);
  //   if (!image) {
  //     throw new NotFoundException(
  //       `Image with ID "${imageId}" not found for this category`,
  //     );
  //   }

  //   return this.imagesService.remove(imageId);
  // }
}
