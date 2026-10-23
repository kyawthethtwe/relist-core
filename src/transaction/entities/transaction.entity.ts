import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ColumnNumericTransformer } from '../../common/transformers/numeric.transformer';
import { User } from '../../users/entities/user/user.entity';
import { TransactionItem } from './transaction-item.entity';

// Money truth only. Written exclusively by checkout, the Stripe webhook,
// cancellation, expiry and refund flows — never by fulfillment code.
export enum PaymentStatus {
  PENDING = 'pending',
  PAID = 'paid',
  CANCELLED = 'cancelled', // cancelled before money moved
  EXPIRED = 'expired',
  REFUNDED = 'refunded',
}

// Fulfillment headline, derived from item statuses at response time.
// Never stored: the items are the single source of truth.
export enum FulfillmentStatus {
  UNFULFILLED = 'unfulfilled', // nothing shipped yet
  IN_TRANSIT = 'in_transit', // at least one item shipped, not all delivered
  DELIVERED = 'delivered', // every active item delivered
  CANCELLED = 'cancelled', // every item cancelled/expired
}

export interface FulfillmentSummary {
  totalItems: number;
  shipped: number;
  delivered: number;
  cancelled: number;
}
@Entity()
@Index(['buyerId', 'paymentStatus']) // Buyer's order history, by status
@Index(['paymentStatus', 'expiresAt']) // Expiry sweep of pending checkouts
export class Transaction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User)
  buyer: User;

  @Column()
  buyerId: string;

  @OneToMany(() => TransactionItem, (item) => item.transaction)
  items: TransactionItem[];

  @Column('numeric', {
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  totalAmount: number;

  @Column('numeric', {
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  totalCommission: number;

  @Column({
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.PENDING,
  })
  paymentStatus: PaymentStatus;

  // Running total of money returned to the buyer: item refunds, the
  // whole-order refund, and refunds made in the Stripe dashboard. Refund
  // flows commit it before calling Stripe, so a charge.refunded webhook for
  // the app's own refund finds it already counted.
  @Column('numeric', {
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  refundedAmount: number;

  // When the payment was confirmed
  @Column({ type: 'timestamp', nullable: true })
  paidAt: Date | null;

  // Unshipped items are cancelled and refunded after this (paidAt +
  // SHIP_BY_DAYS, stamped at payment). Null on orders paid before the rule
  // existed, which the ship-by cron therefore never touches.
  @Column({ type: 'timestamp', nullable: true })
  shipByDeadline: Date | null;

  // Response-only fields, derived from items by TransactionService — not
  // persisted (no column decorators)
  fulfillmentStatus?: FulfillmentStatus;
  fulfillment?: FulfillmentSummary;

  @Column({ type: 'text', nullable: true })
  cancellationReason?: string;

  @Column({ type: 'text', nullable: true })
  paymentMetadata: string; // JSON string for payment details

  @Column({ nullable: true })
  paymentIntentId: string;

  @Column({ type: 'timestamp', nullable: true })
  expiresAt: Date;
  // Shipping handled by sellers
  @Column('json', { nullable: true })
  shippingInstructions: any; // Buyer's address, notes

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
