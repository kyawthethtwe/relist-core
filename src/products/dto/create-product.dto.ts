import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  Min,
} from 'class-validator';
import { ProductCondition, ProductStatus } from '../entities/product.entity';

export class CreateProductDto {
  @IsString()
  title: string;

  @IsString()
  description: string;

  @Transform(({ value }) => parseFloat(String(value)))
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  price: number;

  @IsEnum(ProductCondition)
  condition: ProductCondition;

  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  // Arrives as a JSON string from multipart forms; parse it so the jsonb
  // column stores an object instead of a double-encoded string
  @IsOptional()
  @Transform(({ value }): unknown => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      throw new BadRequestException('attributes must be valid JSON');
    }
  })
  @IsObject()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @Transform(({ value }) => parseFloat(String(value)) || undefined)
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(String(value)) || undefined)
  @IsNumber()
  longitude?: number;

  @IsString()
  categoryId: string;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  isNegotiable?: boolean;

  @IsOptional()
  @Transform(({ value }) => parseInt(String(value), 10) || undefined)
  @IsNumber()
  @Min(1)
  quantity?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(String(value)) || undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  originalPrice?: number;

  @IsOptional()
  @IsString()
  brand?: string;

  @IsOptional()
  @IsString()
  model?: string;

  @IsOptional()
  @Transform(({ value }) => parseInt(String(value), 10) || undefined)
  @IsNumber()
  @Min(1900)
  @Max(new Date().getFullYear())
  yearOfPurchase?: number;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  hasWarranty?: boolean;

  @IsOptional()
  @IsDateString()
  warrantyExpiration?: Date;

  @IsOptional()
  @IsString()
  reasonForSelling?: string;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  isUrgentSale?: boolean;

  @IsOptional()
  @IsDateString()
  availableUntil?: Date;

  @IsOptional()
  @IsUrl({ require_tld: false })
  modelUrl?: string;
}
