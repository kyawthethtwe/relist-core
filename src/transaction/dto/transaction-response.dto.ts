import { ApiProperty } from '@nestjs/swagger';
import {
  FulfillmentStatus,
  PaymentStatus,
} from '../entities/transaction.entity';

export class TransactionItemResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  productId: string;

  @ApiProperty()
  productName: string;

  @ApiProperty()
  sellerId: string;

  @ApiProperty()
  sellerName: string;

  @ApiProperty()
  quantity: number;

  @ApiProperty()
  unitPrice: number;

  @ApiProperty()
  totalPrice: number;

  @ApiProperty()
  commissionAmount: number;

  @ApiProperty()
  sellerPayout: number;

  @ApiProperty()
  status: string;

  @ApiProperty()
  trackingNumber?: string;

  @ApiProperty()
  shippingMethod?: string;

  @ApiProperty()
  shippedAt?: Date;

  @ApiProperty()
  deliveredAt?: Date;
}

export class TransactionResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  buyerId: string;

  @ApiProperty()
  buyerName: string;

  @ApiProperty()
  totalAmount: number;

  @ApiProperty()
  totalCommission: number;

  @ApiProperty({ enum: PaymentStatus })
  paymentStatus: PaymentStatus;

  @ApiProperty({
    enum: FulfillmentStatus,
    description: 'Derived from item statuses at response time',
  })
  fulfillmentStatus: FulfillmentStatus;

  @ApiProperty({
    description: 'Per-item fulfillment progress counts',
    example: { totalItems: 2, shipped: 1, delivered: 0, cancelled: 0 },
  })
  fulfillment: {
    totalItems: number;
    shipped: number;
    delivered: number;
    cancelled: number;
  };

  @ApiProperty()
  paymentIntentId?: string;

  @ApiProperty()
  shippingInstructions: any;

  @ApiProperty({ type: [TransactionItemResponseDto] })
  items: TransactionItemResponseDto[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
