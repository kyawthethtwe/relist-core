import { BadRequestException } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateBy,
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

  // The listing's specs (Model, Year bought, Size...). Arrives as a JSON
  // string from multipart forms; parse it so the jsonb column stores an
  // object instead of a double-encoded string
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
  @ValidateBy({
    name: 'isSpecs',
    validator: {
      validate: (value: unknown) =>
        Object.values(value as object).every((v) => typeof v === 'string'),
      defaultMessage: () => 'attributes must map each spec name to text',
    },
  })
  attributes?: Record<string, string>;

  @IsOptional()
  @IsString()
  location?: string;

  @IsString()
  categoryId: string;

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

  // Matched by search, so it's a field rather than one of the specs
  @IsOptional()
  @IsString()
  brand?: string;
}
