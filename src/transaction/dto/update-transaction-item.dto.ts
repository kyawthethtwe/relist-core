import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { ItemStatus } from '../entities/transaction-item.entity';

export class UpdateTransactionItemDto {
  @ApiProperty({
    description:
      'Item status. Sellers may only set SHIPPED; DELIVERED is set by the ' +
      'carrier/auto-completion flow.',
    enum: ItemStatus,
    required: false,
  })
  @IsOptional()
  @IsEnum(ItemStatus)
  status?: ItemStatus;

  @ApiProperty({
    description: 'Tracking number from shipping service',
    example: 'TH1234567890',
    required: false,
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  trackingNumber?: string;

  @ApiProperty({
    description: 'Shipping method used',
    example: 'Grab Express',
    required: false,
    maxLength: 100,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  shippingMethod?: string;

  // shippedAt is deliberately absent: it is stamped by the server when the
  // seller marks an item shipped. Accepting it from the client would let a
  // seller backdate it past AUTO_DELIVER_DAYS and have the auto-delivery
  // cron close the order without anything actually being shipped.
}
