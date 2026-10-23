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

  @ApiProperty({
    description:
      'When money was returned for this item (item refund or whole-order ' +
      'refund). An unshipped item is also cancelled; a shipped or delivered ' +
      'one keeps its status.',
    nullable: true,
  })
  refundedAt: Date | null;

  @ApiProperty({
    description: 'Amount returned for this item',
    nullable: true,
  })
  refundAmount: number | null;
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

  @ApiProperty({
    description:
      'Money returned to the buyer so far (item refunds, whole-order ' +
      'refund, refunds made in Stripe)',
  })
  refundedAmount: number;

  @ApiProperty({
    description: 'When the payment was confirmed',
    nullable: true,
  })
  paidAt: Date | null;

  @ApiProperty({
    description:
      'Unshipped items are cancelled and refunded after this; null for ' +
      'orders paid before the ship-by rule existed',
    nullable: true,
  })
  shipByDeadline: Date | null;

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

  @ApiProperty({
    description: 'Omitted for a seller viewing an order they did not buy',
  })
  paymentIntentId?: string;

  @ApiProperty({
    description:
      'Omitted for a seller viewing an order they did not buy unless the ' +
      'order is paid',
  })
  shippingInstructions: any;

  @ApiProperty({
    type: [TransactionItemResponseDto],
    description:
      'A seller viewing an order they did not buy gets only their own items, and the totals are computed from those items',
  })
  items: TransactionItemResponseDto[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
