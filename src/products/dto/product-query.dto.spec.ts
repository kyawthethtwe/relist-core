import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ProductCondition } from '../entities/product.entity';
import { ProductFacetsQueryDto, ProductQueryDto } from './product-query.dto';

describe('ProductQueryDto', () => {
  it('reads a comma-separated list', () => {
    const dto = plainToInstance(ProductQueryDto, {
      categorySlug: 'fashion, books',
      condition: 'new,good',
    });

    expect(dto.categorySlug).toEqual(['fashion', 'books']);
    expect(dto.condition).toEqual([
      ProductCondition.NEW,
      ProductCondition.GOOD,
    ]);
  });

  it('reads a repeated parameter', () => {
    const dto = plainToInstance(ProductQueryDto, {
      categorySlug: ['fashion', 'books'],
    });

    expect(dto.categorySlug).toEqual(['fashion', 'books']);
  });

  it('reads a single value as a list of one', async () => {
    const dto = plainToInstance(ProductQueryDto, { condition: 'good' });

    expect(dto.condition).toEqual([ProductCondition.GOOD]);
    expect(await validate(dto)).toEqual([]);
  });

  it('rejects a list with an unknown condition', async () => {
    const dto = plainToInstance(ProductQueryDto, { condition: 'good,mint' });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toEqual(['condition']);
  });
});

describe('ProductFacetsQueryDto', () => {
  it('parses filters like the list does', async () => {
    const dto = plainToInstance(ProductFacetsQueryDto, {
      categorySlug: 'fashion,books',
      minPrice: '100',
    });

    expect(dto.categorySlug).toEqual(['fashion', 'books']);
    expect(dto.minPrice).toBe(100);
    expect(await validate(dto)).toEqual([]);
  });
});
