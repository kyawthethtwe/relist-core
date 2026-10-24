import { PartialType } from '@nestjs/mapped-types';
import { Transform } from 'class-transformer';
import { IsArray, IsEnum, IsOptional, IsUUID } from 'class-validator';
import { ProductStatus } from '../entities/product.entity';
import { CreateProductDto } from './create-product.dto';

export class UpdateProductDto extends PartialType(CreateProductDto) {
  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  // Existing photos to delete. Files uploaded in the same request are added
  // to the gallery, not swapped in for it. Multipart sends one value as a
  // string and repeated values as an array.
  @IsOptional()
  @Transform(({ value }): unknown =>
    typeof value === 'string' ? [value] : value,
  )
  @IsArray()
  @IsUUID('all', { each: true })
  removeImageIds?: string[];
}
