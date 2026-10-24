import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsDefined,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import { CreateTransactionItemDto } from './create-transaction-item.dto';

// Whitespace-only fields would pass @IsNotEmpty and leave the seller
// without an address to ship to
const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class ShippingInfoDto {
  @ApiProperty({
    description: 'Recipient name',
    example: 'John Doe',
    maxLength: 100,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  recipientName: string;

  @ApiProperty({
    description: 'Phone number',
    example: '+66123456789',
    maxLength: 30,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  phone: string;

  @ApiProperty({
    description: 'Full address',
    example: '123 Main St, Bangkok, Thailand 10110',
    maxLength: 500,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  address: string;

  @ApiProperty({
    description: 'Additional delivery notes',
    example: 'Leave at front desk',
    required: false,
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class CreateTransactionDto {
  @ApiProperty({
    description: 'Array of items to purchase',
    type: [CreateTransactionItemDto],
  })
  @IsArray()
  @ArrayNotEmpty({ message: 'An order needs at least one item' })
  // One line per listing: a repeated product used to fail as "Some products
  // not found"; its quantity is what buys more than one
  @ArrayUnique((item: CreateTransactionItemDto) => item.productId, {
    message: 'Each listing can only appear once in an order',
  })
  @ValidateNested({ each: true })
  @Type(() => CreateTransactionItemDto)
  items: CreateTransactionItemDto[];

  @ApiProperty({
    description: 'Shipping information',
    type: ShippingInfoDto,
  })
  // @ValidateNested alone passes when the field is missing altogether
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ShippingInfoDto)
  shippingInfo: ShippingInfoDto;

  @ApiProperty({
    description: 'Payment method',
    example: 'stripe',
    required: false,
  })
  @IsOptional()
  @IsString()
  paymentMethod?: string;
}
