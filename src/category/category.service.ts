import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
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
  ) {}

  // Categories have no image: the frontend picks each one's icon by slug
  async create(createCategoryDto: CreateCategoryDto): Promise<Category> {
    const slug = await this.generateUniqueSlug(createCategoryDto.name);

    const category = this.categoryRepository.create({
      ...createCategoryDto,
      slug,
    });
    return this.categoryRepository.save(category);
  }

  // find all categories
  async findAll(): Promise<Category[]> {
    const categories = await this.categoryRepository.find();
    return Promise.all(categories.map((category) => this.ensureSlug(category)));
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
    return `Category has been deleted successfully`;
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
}
