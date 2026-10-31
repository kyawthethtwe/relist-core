import { BadRequestException } from '@nestjs/common';
import { PickType } from '@nestjs/mapped-types';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  IsUUID,
} from 'class-validator';
import { ProductCondition } from '../entities/product.entity';

// A list arrives comma-separated or as a repeated parameter
const toList = ({ value }: { value: unknown }) =>
  String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export class ProductQueryDto {
  @IsOptional()
  @Transform(({ value }) => parseInt(String(value)))
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => parseInt(String(value)))
  @IsNumber()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @Transform(toList)
  @IsString({ each: true })
  categorySlug?: string[];

  @IsOptional()
  @Transform(toList)
  @IsEnum(ProductCondition, { each: true })
  condition?: ProductCondition[];

  @IsOptional()
  @Transform(({ value }) => parseFloat(String(value)))
  @IsNumber()
  @Min(0)
  minPrice?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(String(value)))
  @IsNumber()
  @Min(0)
  maxPrice?: number;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsUUID()
  sellerId?: string;

  // There is deliberately no status filter: public lists only ever show
  // active listings, and ?status=hidden used to list everyone's hidden ones.
  // Sellers see their other listings through /products/my-products.

  @IsOptional()
  @IsEnum(['price', 'createdAt', 'viewCount', 'relevance'])
  sortBy?: 'price' | 'createdAt' | 'viewCount' | 'relevance' = 'createdAt';

  @IsOptional()
  @IsEnum(['ASC', 'DESC'])
  sortOrder?: 'ASC' | 'DESC' = 'DESC';

  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => {
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (typeof value === 'boolean') return value;
    throw new BadRequestException('favorited must be a boolean');
  })
  favorited?: boolean;

  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => {
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (typeof value === 'boolean') return value;
    throw new BadRequestException('includeImages must be a boolean');
  })
  includeImages?: boolean = true;
}

// The filters the listings page offers, which its facet counts follow
export class ProductFacetsQueryDto extends PickType(ProductQueryDto, [
  'search',
  'categorySlug',
  'condition',
  'minPrice',
  'maxPrice',
] as const) {}
