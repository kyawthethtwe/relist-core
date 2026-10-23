import {
  BeforeInsert,
  BeforeUpdate,
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../common/transformers/numeric.transformer';
import { Product } from '../../products/entities/product.entity';
import { User } from '../../users/entities/user/user.entity';
import { Transaction } from './transaction.entity';

// The item is the fulfillment unit: paid ("to ship") → shipped → delivered.
// Delivery is confirmed by the carrier flow / auto-completion, not by users.
export enum ItemStatus {
  PENDING = 'pending',
  PAID = 'paid',
  SHIPPED = 'shipped',
  DELIVERED = 'delivered',
  CANCELLED = 'cancelled',
  EXPIRED = 'expired',
}

@Entity()
@Index(['transactionId']) // Loading an order's items
@Index(['productId', 'status']) // Open orders for a listing
@Index(['sellerId', 'status']) // Seller's orders, by fulfillment status
@Index(['status', 'shippedAt']) // Auto-delivery sweep of shipped items
export class TransactionItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Transaction, (transaction) => transaction.items)
  transaction: Transaction;

  @Column()
  transactionId: string;

  @ManyToOne(() => Product)
  product: Product;

  @Column()
  productId: string;

  @ManyToOne(() => User) // Individual seller per item
  seller: User;

  @Column()
  sellerId: string;

  @Column('int')
  quantity: number;

  @Column('numeric', { transformer: new ColumnNumericTransformer() })
  unitPrice: number;

  @Column('numeric', { transformer: new ColumnNumericTransformer() })
  totalPrice: number; // unitPrice * quantity

  @Column('numeric', {
    default: 0.05,
    transformer: new ColumnNumericTransformer(),
  }) // 5%
  commissionRate: number = 0.05;

  @Column('numeric', { transformer: new ColumnNumericTransformer() })
  commissionAmount: number;

  @Column('numeric', { transformer: new ColumnNumericTransformer() })
  sellerPayout: number;

  // Individual item status (useful when different sellers ship separately)
  @Column({
    type: 'enum',
    enum: ItemStatus,
    default: ItemStatus.PENDING,
  })
  status: ItemStatus;

  // Seller-specific shipping info
  @Column({ nullable: true })
  trackingNumber: string;

  @Column({ nullable: true })
  shippingMethod: string; // "Grab", "Lalamove", etc.

  @Column({ type: 'timestamp', nullable: true })
  shippedAt: Date;

  @Column({ type: 'timestamp', nullable: true })
  deliveredAt: Date;

  // Money returned to the buyer for this line, by an item refund or a
  // whole-order refund. An unshipped line is cancelled as well; a shipped or
  // delivered one keeps its status, because the goods already left the
  // seller. refundedAt is the marker: refundAmount reads as NaN when null
  // (ColumnNumericTransformer parses null too).
  @Column({ type: 'timestamp', nullable: true })
  refundedAt: Date | null;

  @Column('numeric', {
    nullable: true,
    transformer: new ColumnNumericTransformer(),
  })
  refundAmount: number | null;

  @BeforeInsert()
  @BeforeUpdate()
  calculateAmounts() {
    this.totalPrice = +(this.unitPrice * this.quantity).toFixed(2);
    this.commissionAmount = +(this.totalPrice * this.commissionRate).toFixed(2);
    this.sellerPayout = +(this.totalPrice - this.commissionAmount).toFixed(2);
  }
}
