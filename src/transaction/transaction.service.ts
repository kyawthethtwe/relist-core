// src/transaction/transaction.service.ts
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import Stripe from 'stripe';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  LessThan,
  MoreThan,
  MoreThanOrEqual,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { Product, ProductStatus } from '../products/entities/product.entity';
import { ProductCacheService } from '../products/services/product-cache.service';
import { User, UserRole } from '../users/entities/user/user.entity';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { CreatePaymentIntentDto } from './dto/payment-intent.dto';
import { TransactionQueryDto } from './dto/transaction-query.dto';
import { UpdateTransactionItemDto } from './dto/update-transaction-item.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import {
  ItemStatus,
  TransactionItem,
} from './entities/transaction-item.entity';
import {
  FulfillmentStatus,
  PaymentStatus,
  Transaction,
} from './entities/transaction.entity';
import { StripeService } from '../stripe/stripe.service';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';

// A line cancelled by a refund; its stock comes back once the money has
interface ReleasedItem {
  id: string;
  productId: string;
  sellerId: string;
  quantity: number;
}

// What a refund flow committed before calling Stripe, and what undoing it
// takes if Stripe turns the refund down
interface CommittedRefund {
  transactionId: string;
  paymentIntentId: string;
  // Key under paymentMetadata.refunds: 'order' or 'item:<id>'
  scope: string;
  // Currency units, never more than the order still holds
  amount: number;
  refundedAt: Date;
  reason?: string;
  // Lines this refund cancelled; restocked once the refund went through
  releasedItems: ReleasedItem[];
  // Shipped/delivered lines it marked refunded, status untouched
  stampedItemIds: string[];
  // It moved paymentStatus paid → refunded
  closedOrder: boolean;
  // It overwrote cancellationReason, which held this before
  replacedCancellationReason?: { previous?: string };
}

// Statuses in which a payment intent can still be handed to the buyer
const REUSABLE_INTENT_STATUSES: string[] = [
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
];
// Money is already moving under the intent
const BUSY_INTENT_STATUSES: string[] = [
  'processing',
  'requires_capture',
  'succeeded',
];

@Injectable()
export class TransactionService {
  // Checkout reserves stock 30 minutes before any money moves, so an unpaid
  // order is a lock on inventory nobody else can buy. The route's rate limit
  // caps how fast orders can be opened; this caps how many one buyer can
  // hold open at once, which is what makes the lock permanent.
  private static readonly MAX_PENDING_TRANSACTIONS = 3;

  private readonly logger = new Logger(TransactionService.name);
  // Platform commission as a fraction (e.g. 0.05 = 5%)
  private readonly commissionRate: number;
  // Days after shippedAt when an item is auto-marked delivered (fallback
  // until carrier tracking integration confirms deliveries)
  private readonly autoDeliverDays: number;
  // Days after payment a seller has to ship before the item is cancelled
  // and refunded
  private readonly shipByDays: number;
  constructor(
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    @InjectRepository(TransactionItem)
    private transactionItemRepository: Repository<TransactionItem>,
    @InjectRepository(Product)
    private productRepository: Repository<Product>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    private dataSource: DataSource,
    private stripeService: StripeService,
    private configService: ConfigService,
    private productCacheService: ProductCacheService,
  ) {
    const configured = parseFloat(
      this.configService.get<string>('DEFAULT_COMMISSION_RATE') ?? '',
    );
    this.commissionRate =
      Number.isFinite(configured) && configured >= 0 && configured < 1
        ? configured
        : 0.05;

    const configuredDays = parseInt(
      this.configService.get<string>('AUTO_DELIVER_DAYS') ?? '',
      10,
    );
    this.autoDeliverDays =
      Number.isFinite(configuredDays) && configuredDays > 0
        ? configuredDays
        : 10;

    const configuredShipBy = parseInt(
      this.configService.get<string>('SHIP_BY_DAYS') ?? '',
      10,
    );
    this.shipByDays =
      Number.isFinite(configuredShipBy) && configuredShipBy > 0
        ? configuredShipBy
        : 7;
  }

  async createTransaction(
    buyerId: string,
    createTransactionDto: CreateTransactionDto,
  ): Promise<Transaction> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      this.logger.log('Creating transaction for buyer: ' + buyerId);
      // 1. Validate buyer exists
      const buyer = await this.userRepository.findOne({
        where: { id: buyerId },
      });
      if (!buyer) {
        throw new NotFoundException('Buyer not found');
      }

      // 1b. Cap how many unpaid orders one buyer can hold at once. Orders
      // that are already past expiresAt are excluded: the sweep cron only
      // runs every 10 minutes, and counting rows it has not reached yet
      // would block a legitimate retry for that whole window.
      const heldOrders = await queryRunner.manager.count(Transaction, {
        where: {
          buyerId,
          paymentStatus: PaymentStatus.PENDING,
          expiresAt: MoreThan(new Date()),
        },
      });
      if (heldOrders >= TransactionService.MAX_PENDING_TRANSACTIONS) {
        throw new BadRequestException(
          `You already have ${heldOrders} unpaid orders. Pay for or cancel one before starting another.`,
        );
      }

      // 2. Validate all products exist and are available
      const productIds = createTransactionDto.items.map(
        (item) => item.productId,
      );
      this.logger.log('Product IDs: ' + productIds.map((id) => id).join(', '));

      const products = await this.productRepository.find({
        where: { id: In(productIds) },
        relations: ['seller'], // Load seller relationship
      });
      this.logger.log('Products: ' + products.map((p) => p.title).join(', '));
      if (products.length !== productIds.length) {
        throw new BadRequestException('Some products not found');
      }

      // 3. Check product availability and stock. Only ACTIVE listings are for
      // sale: the catalogue hides every other status, but a cart or a direct
      // product link can still point at one the seller has since marked sold
      // or hidden — and markAsSold leaves quantity and isAvailable untouched.
      const unavailableProducts = products.filter(
        (product) =>
          product.status !== ProductStatus.ACTIVE ||
          !product.isAvailable ||
          product.quantity === 0,
      );
      this.logger.log(
        'Unavailable products: ' +
          unavailableProducts.map((p) => p.title).join(', '),
      );
      if (unavailableProducts.length > 0) {
        throw new BadRequestException(
          `Products not available: ${unavailableProducts.map((p) => p.title).join(', ')}`,
        );
      }

      // 4. Validate quantities
      for (const item of createTransactionDto.items) {
        const product = products.find((p) => p.id === item.productId);
        if (!product) {
          throw new BadRequestException(`Product ${item.productId} not found`);
        }
        if (item.quantity > product.quantity) {
          throw new BadRequestException(
            `Insufficient stock for ${product.title}. Available: ${product.quantity}, Requested: ${item.quantity}`,
          );
        }
      }

      // 5. Create transaction
      const expirationTime = new Date();
      expirationTime.setMinutes(expirationTime.getMinutes() + 30); // 30 minutes from now for payment
      const transaction = this.transactionRepository.create({
        buyerId,
        buyer,
        shippingInstructions: createTransactionDto.shippingInfo,
        paymentStatus: PaymentStatus.PENDING,
        expiresAt: expirationTime,
      });

      const savedTransaction = await queryRunner.manager.save(transaction);

      // 6. Create transaction items
      let totalAmount = 0;
      let totalCommission = 0;
      const transactionItems: TransactionItem[] = [];

      for (const itemDto of createTransactionDto.items) {
        const product = products.find((p) => p.id === itemDto.productId);
        if (!product) {
          throw new BadRequestException(
            `Product ${itemDto.productId} not found`,
          );
        }
        const unitPrice = product.price;

        const transactionItem = this.transactionItemRepository.create({
          transactionId: savedTransaction.id,
          transaction: savedTransaction,
          productId: product.id,
          product,
          sellerId: product.sellerId,
          seller: product.seller,
          quantity: itemDto.quantity,
          unitPrice,
          commissionRate: this.commissionRate,
          status: ItemStatus.PENDING,
        });

        // Commission will be calculated by @BeforeInsert hook
        const savedItem = await queryRunner.manager.save(transactionItem);

        transactionItems.push(savedItem);

        totalAmount += savedItem.totalPrice;
        totalCommission += savedItem.commissionAmount;

        // 7. Atomically decrement stock; the quantity guard prevents
        // overselling when two buyers purchase the same product concurrently
        const stockUpdate = await queryRunner.manager.update(
          Product,
          { id: product.id, quantity: MoreThanOrEqual(itemDto.quantity) },
          { quantity: () => `quantity - ${itemDto.quantity}` },
        );
        if (!stockUpdate.affected) {
          throw new BadRequestException(
            `Insufficient stock for ${product.title}`,
          );
        }
      }

      // 7b. Listings whose last units this order took are now RESERVED
      await this.syncSaleStatus(queryRunner.manager, productIds);

      // 8. Update transaction totals
      await queryRunner.manager.update(Transaction, savedTransaction.id, {
        totalAmount,
        totalCommission,
      });

      await queryRunner.commitTransaction();
      await this.invalidateProductCaches(transactionItems);

      // 9. Return transaction with items (buyer view)
      return this.findOne(savedTransaction.id, buyerId);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async findAll(
    query: TransactionQueryDto,
    viewerId?: string,
    viewerRole?: UserRole,
  ): Promise<{
    data: Transaction[];
    total: number;
    page: number;
    limit: number;
  }> {
    const queryBuilder = this.transactionRepository
      .createQueryBuilder('transaction')
      .leftJoinAndSelect('transaction.buyer', 'buyer')
      .leftJoinAndSelect('transaction.items', 'items')
      .leftJoinAndSelect('items.product', 'product')
      .leftJoinAndSelect('items.seller', 'seller');

    // Apply filters
    if (query.paymentStatus) {
      queryBuilder.andWhere('transaction.paymentStatus = :paymentStatus', {
        paymentStatus: query.paymentStatus,
      });
    }

    if (query.fulfillmentStatus) {
      this.applyFulfillmentFilter(queryBuilder, query.fulfillmentStatus);
    }

    if (query.buyerId) {
      queryBuilder.andWhere('transaction.buyerId = :buyerId', {
        buyerId: query.buyerId,
      });
    }

    if (query.sellerId) {
      queryBuilder.andWhere('items.sellerId = :sellerId', {
        sellerId: query.sellerId,
      });
    }

    if (query.fromDate) {
      queryBuilder.andWhere('transaction.createdAt >= :fromDate', {
        fromDate: query.fromDate,
      });
    }

    if (query.toDate) {
      queryBuilder.andWhere('transaction.createdAt <= :toDate', {
        toDate: query.toDate,
      });
    }

    // Pagination
    const limit = query.limit || 10;
    const page = query.page || 1;
    const skip = (page - 1) * limit;

    queryBuilder.skip(skip).take(limit);
    queryBuilder.orderBy('transaction.createdAt', 'DESC');

    const [data, total] = await queryBuilder.getManyAndCount();

    return {
      data: data.map((transaction) =>
        this.toTransactionResponse(transaction, viewerId, viewerRole),
      ),
      total,
      page,
      limit,
    };
  }

  // Fulfillment is derived from items, so filtering on it uses correlated
  // EXISTS subqueries against transaction_item ("active" = not cancelled or
  // expired). refundedAt plays no part: a refunded line counts by its
  // status. Mirrors deriveFulfillmentStatus — keep the two in sync.
  private applyFulfillmentFilter(
    queryBuilder: SelectQueryBuilder<Transaction>,
    fulfillmentStatus: FulfillmentStatus,
  ): void {
    const activeItems = `SELECT 1 FROM transaction_item fi WHERE fi."transactionId" = transaction.id AND fi.status NOT IN ('cancelled', 'expired')`;

    switch (fulfillmentStatus) {
      case FulfillmentStatus.CANCELLED:
        queryBuilder.andWhere(`NOT EXISTS (${activeItems})`);
        break;
      case FulfillmentStatus.DELIVERED:
        queryBuilder
          .andWhere(`EXISTS (${activeItems})`)
          .andWhere(`NOT EXISTS (${activeItems} AND fi.status != 'delivered')`);
        break;
      case FulfillmentStatus.IN_TRANSIT:
        queryBuilder
          .andWhere(
            `EXISTS (${activeItems} AND fi.status IN ('shipped', 'delivered'))`,
          )
          .andWhere(`EXISTS (${activeItems} AND fi.status != 'delivered')`);
        break;
      case FulfillmentStatus.UNFULFILLED:
        queryBuilder
          .andWhere(`EXISTS (${activeItems})`)
          .andWhere(
            `NOT EXISTS (${activeItems} AND fi.status IN ('shipped', 'delivered'))`,
          );
        break;
    }
  }

  // Raw entity load for internal flows that need full relations (e.g. the
  // buyer's Stripe customer id when creating a payment intent). HTTP-facing
  // methods must go through findOne, which sanitizes user objects.
  async findOneEntity(id: string): Promise<Transaction> {
    const transaction = await this.transactionRepository.findOne({
      where: { id },
      relations: [
        'buyer',
        'items',
        'items.product',
        'items.product.images',
        'items.seller',
      ],
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }
    return transaction;
  }

  async findOne(
    id: string,
    requesterId?: string,
    requesterRole?: UserRole,
  ): Promise<Transaction> {
    const transaction = await this.findOneEntity(id);

    // Authorization: Only buyer, sellers involved, or admin can access
    if (
      requesterId &&
      requesterRole !== UserRole.ADMIN &&
      !this.isTransactionOwner(transaction, requesterId)
    ) {
      throw new ForbiddenException(
        'You do not have permission to access this transaction',
      );
    }

    return this.toTransactionResponse(transaction, requesterId, requesterRole);
  }

  // Counterparties only need a display identity, never contact details or
  // Stripe ids; the shipping contact lives in shippingInstructions
  private toPublicUser(user?: User): User | undefined {
    if (!user) return user;
    return {
      id: user.id,
      name: user.name,
      avatarUrl: user.avatarUrl,
    } as User;
  }

  // Admins and the users themselves see full records; everyone else only
  // gets a display identity for their counterparties. A seller on someone
  // else's order sees only their own lines (see sellerViewOf).
  private toTransactionResponse(
    transaction: Transaction,
    viewerId?: string,
    viewerRole?: UserRole,
  ): Transaction {
    const isAdmin = viewerRole === UserRole.ADMIN;
    const isSellerView =
      !isAdmin &&
      !!viewerId &&
      transaction.buyerId !== viewerId &&
      !!transaction.items?.some((item) => item.sellerId === viewerId);

    const items = transaction.items
      ?.filter((item) => !isSellerView || item.sellerId === viewerId)
      .map(
        (item) =>
          ({
            ...this.withRefundAmount(item),
            seller:
              isAdmin || item.sellerId === viewerId
                ? item.seller
                : (this.toPublicUser(item.seller) as User),
          }) as TransactionItem,
      );

    return {
      ...transaction,
      ...(isSellerView ? this.sellerViewOf(transaction, items) : {}),
      buyer:
        isAdmin || transaction.buyerId === viewerId
          ? transaction.buyer
          : (this.toPublicUser(transaction.buyer) as User),
      items,
      // Fulfillment is derived from the items at response time: a headline
      // status plus per-item counts so partial states stay visible
      fulfillmentStatus: this.deriveFulfillmentStatus(items),
      fulfillment: {
        totalItems: items?.length ?? 0,
        shipped:
          items?.filter((item) => item.status === ItemStatus.SHIPPED).length ??
          0,
        delivered:
          items?.filter((item) => item.status === ItemStatus.DELIVERED)
            .length ?? 0,
        cancelled:
          items?.filter((item) =>
            [ItemStatus.CANCELLED, ItemStatus.EXPIRED].includes(item.status),
          ).length ?? 0,
      },
    } as Transaction;
  }

  // What a seller sees of an order they sell into but did not buy: totals
  // over their own lines only, none of the buyer's payment details, and the
  // shipping address only while the order is paid — before payment and
  // after a refund there is nothing for them to ship.
  private sellerViewOf(
    transaction: Transaction,
    sellerItems: TransactionItem[],
  ): Partial<Transaction> {
    const sum = (amount: (item: TransactionItem) => number | null) =>
      +sellerItems
        .reduce((total, item) => total + (Number(amount(item)) || 0), 0)
        .toFixed(2);

    return {
      totalAmount: sum((item) => item.totalPrice),
      totalCommission: sum((item) => item.commissionAmount),
      refundedAmount: sum((item) => item.refundAmount),
      paymentIntentId: undefined,
      paymentMetadata: undefined,
      shippingInstructions:
        transaction.paymentStatus === PaymentStatus.PAID
          ? (transaction.shippingInstructions as unknown)
          : undefined,
    };
  }

  // A null numeric column comes back from ColumnNumericTransformer as NaN
  private withRefundAmount(item: TransactionItem): TransactionItem {
    return {
      ...item,
      refundAmount: Number.isFinite(item.refundAmount)
        ? item.refundAmount
        : null,
    } as TransactionItem;
  }

  // Refunded lines count by their item status, like every other line: an
  // unshipped refund is cancelled (inactive), a shipped or delivered one
  // keeps counting as shipped/delivered because the goods did move.
  // Fulfillment follows the goods; refunds are the money track.
  // Mirrors applyFulfillmentFilter — keep the two in sync
  private deriveFulfillmentStatus(
    items?: TransactionItem[],
  ): FulfillmentStatus {
    const activeItems = (items ?? []).filter(
      (item) =>
        ![ItemStatus.CANCELLED, ItemStatus.EXPIRED].includes(item.status),
    );

    if (!activeItems.length) {
      return FulfillmentStatus.CANCELLED;
    }
    if (activeItems.every((item) => item.status === ItemStatus.DELIVERED)) {
      return FulfillmentStatus.DELIVERED;
    }
    if (
      activeItems.some((item) =>
        [ItemStatus.SHIPPED, ItemStatus.DELIVERED].includes(item.status),
      )
    ) {
      return FulfillmentStatus.IN_TRANSIT;
    }
    return FulfillmentStatus.UNFULFILLED;
  }

  async findByBuyer(
    buyerId: string,
    query: TransactionQueryDto,
  ): Promise<{
    data: Transaction[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.findAll({ ...query, buyerId });
  }

  async findBySeller(
    sellerId: string,
    query: TransactionQueryDto,
  ): Promise<{
    data: Transaction[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.findAll({ ...query, sellerId });
  }

  //update transaction details
  async updateTransaction(
    id: string,
    updateTransactionDto: UpdateTransactionDto,
    requesterId?: string,
    requesterRole?: UserRole,
  ): Promise<Transaction> {
    const transaction = await this.findOne(id, requesterId, requesterRole);

    if (updateTransactionDto.paymentStatus) {
      // Payment status is money truth: every value except an admin refund is
      // owned by a dedicated flow (checkout, webhook, cancellation, expiry)
      if (updateTransactionDto.paymentStatus !== PaymentStatus.REFUNDED) {
        throw new BadRequestException(
          'Only REFUNDED can be set directly; other payment statuses are managed by their own flows',
        );
      }
      if (transaction.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestException('Only paid transactions can be refunded');
      }

      // REFUNDED must move real money, not just flip a flag
      return this.refundPaidTransaction(
        transaction,
        updateTransactionDto.cancellationReason,
        requesterId,
        requesterRole,
      );
    }

    await this.transactionRepository.update(id, updateTransactionDto);
    return this.findOne(id, requesterId, requesterRole);
  }

  // Admin-triggered refund of a paid order (any fulfillment stage — that is
  // an admin judgement call). Refunds only what the order still holds: item
  // refunds and refunds made in Stripe already returned the rest.
  private async refundPaidTransaction(
    transaction: Transaction,
    reason?: string,
    viewerId?: string,
    viewerRole?: UserRole,
  ): Promise<Transaction> {
    if (!transaction.paymentIntentId) {
      throw new BadRequestException(
        'Cannot refund a transaction without payment intent ID',
      );
    }

    const refund = await this.runInTransaction((manager) =>
      this.commitOrderRefund(manager, transaction.id, { reason }),
    );
    await this.settleRefund(refund);
    return this.findOne(transaction.id, viewerId, viewerRole);
  }

  // First half of a whole-order refund (admin refund, buyer cancellation of
  // a paid order): closes the order and marks every line not yet refunded,
  // under the order's row lock. Committed before Stripe is called — see
  // settleRefund. With expectedItems (the buyer's cancellation) nothing may
  // have shipped and every line the buyer saw open must still be open.
  private async commitOrderRefund(
    manager: EntityManager,
    transactionId: string,
    options: { reason?: string; expectedItems?: TransactionItem[] },
  ): Promise<CommittedRefund> {
    const refusal = options.expectedItems
      ? 'Transaction is no longer cancellable in its current state'
      : 'Transaction is no longer refundable in its current state';

    const current = await this.lockTransaction(manager, transactionId);
    if (current?.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException(refusal);
    }

    const updateResult = await manager.update(
      Transaction,
      { id: transactionId, paymentStatus: PaymentStatus.PAID },
      {
        paymentStatus: PaymentStatus.REFUNDED,
        refundedAmount: current.totalAmount,
        ...(options.reason ? { cancellationReason: options.reason } : {}),
      },
    );
    if (!updateResult.affected) {
      throw new BadRequestException(refusal);
    }

    // The money is going back, so anything not yet handed to a carrier is
    // cancelled; its stock returns once the refund has gone through.
    // Shipped/delivered items keep their status: those goods physically left
    // the seller, and restoring stock for them would resell inventory that
    // no longer exists.
    const refundedAt = new Date();
    const releasedItems = await this.updateOpenItems(
      manager,
      { transactionId, statuses: [ItemStatus.PENDING, ItemStatus.PAID] },
      {
        status: ItemStatus.CANCELLED,
        refundedAt,
        refundAmount: () => '"totalPrice"',
      },
    );

    let stampedItems: ReleasedItem[] = [];
    if (options.expectedItems) {
      this.assertEveryItemChanged(releasedItems, options.expectedItems);
    } else {
      stampedItems = await this.updateOpenItems(
        manager,
        {
          transactionId,
          statuses: [ItemStatus.SHIPPED, ItemStatus.DELIVERED],
        },
        { refundedAt, refundAmount: () => '"totalPrice"' },
      );
    }

    return {
      transactionId,
      paymentIntentId: current.paymentIntentId,
      scope: 'order',
      amount: this.roundMoney(current.totalAmount - current.refundedAmount),
      refundedAt,
      reason: options.reason,
      releasedItems,
      stampedItemIds: stampedItems.map((item) => item.id),
      closedOrder: true,
      replacedCancellationReason: options.reason
        ? { previous: current.cancellationReason }
        : undefined,
    };
  }

  // The buyer cancels the order they were shown. A line that changed since
  // (shipped, or cancelled on its own) means that is no longer the order,
  // so the whole cancellation rolls back rather than half-apply.
  private assertEveryItemChanged(
    changed: ReleasedItem[],
    expected: TransactionItem[],
  ): void {
    const changedIds = new Set(changed.map((item) => item.id));
    if (
      changed.length !== expected.length ||
      expected.some((item) => !changedIds.has(item.id))
    ) {
      throw new BadRequestException(
        'Transaction is no longer cancellable in its current state',
      );
    }
  }

  // First half of a single-line refund. The buyer's cancellation and the
  // ship-by deadline cancel an unshipped line (cancel: true); an admin
  // refund of a shipped or delivered line only records the refund, since
  // the goods already left the seller. The last open line closes the order
  // as refunded. Then settleRefund moves the money.
  private async refundItem(
    item: TransactionItem,
    options: { cancel: boolean; reason?: string },
  ): Promise<void> {
    const refund = await this.runInTransaction(async (manager) => {
      const current = await this.lockTransaction(manager, item.transactionId);
      if (current?.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestException(
          'Transaction is no longer refundable in its current state',
        );
      }
      if (!current.paymentIntentId) {
        throw new BadRequestException(
          'Cannot refund a transaction without payment intent ID',
        );
      }

      // Never more than the order still holds: a refund made in the Stripe
      // dashboard may already have returned part of it
      const amount = this.roundMoney(
        Math.max(
          0,
          Math.min(
            item.totalPrice,
            current.totalAmount - current.refundedAmount,
          ),
        ),
      );
      const refundedAt = new Date();
      const changed = await this.updateOpenItems(
        manager,
        {
          itemIds: [item.id],
          statuses: options.cancel
            ? [ItemStatus.PAID]
            : [ItemStatus.SHIPPED, ItemStatus.DELIVERED],
        },
        {
          ...(options.cancel ? { status: ItemStatus.CANCELLED } : {}),
          refundedAt,
          refundAmount: amount,
        },
      );
      if (!changed.length) {
        throw new BadRequestException(
          'Item can no longer be refunded in its current state',
        );
      }

      // With every line cancelled or refunded, all of the order's money has
      // gone back. Other refund flows wait on the row lock above, so this
      // count cannot race another refund of the same order.
      const openItems = await manager.count(TransactionItem, {
        where: {
          transactionId: item.transactionId,
          status: Not(In([ItemStatus.CANCELLED, ItemStatus.EXPIRED])),
          refundedAt: IsNull(),
        },
      });
      const closesOrder = openItems === 0;
      const setsReason =
        closesOrder && !current.cancellationReason && !!options.reason;

      await manager.update(
        Transaction,
        { id: item.transactionId, paymentStatus: PaymentStatus.PAID },
        {
          refundedAmount: this.roundMoney(current.refundedAmount + amount),
          ...(closesOrder ? { paymentStatus: PaymentStatus.REFUNDED } : {}),
          ...(setsReason ? { cancellationReason: options.reason } : {}),
        },
      );

      return {
        transactionId: item.transactionId,
        paymentIntentId: current.paymentIntentId,
        scope: `item:${item.id}`,
        amount,
        refundedAt,
        reason: options.reason,
        releasedItems: options.cancel ? changed : [],
        stampedItemIds: options.cancel ? [] : [item.id],
        closedOrder: closesOrder,
        replacedCancellationReason: setsReason ? {} : undefined,
      };
    });

    await this.settleRefund(refund);
  }

  // Second half of every refund. The state change is already committed, so
  // the database can never say "paid" for money that went back. Stripe is
  // called after the commit with an idempotency key tied to this attempt (a
  // retried request returns the first one's refund, never a second one),
  // the result is recorded, and only then does the stock come back.
  private async settleRefund(refund: CommittedRefund): Promise<void> {
    const amountInCents = Math.round(refund.amount * 100);
    const idempotencyKey = `refund-${refund.transactionId}-${refund.scope}-${refund.refundedAt.getTime()}`;

    if (amountInCents > 0) {
      let stripeRefund: Stripe.Refund;
      try {
        stripeRefund = await this.stripeService.createRefund({
          paymentId: refund.paymentIntentId,
          amount: amountInCents,
          reason: 'requested_by_customer',
          metadata: {
            transactionId: refund.transactionId,
            scope: refund.scope,
            ...(refund.reason ? { note: refund.reason } : {}),
          },
          idempotencyKey,
        });
      } catch (error: unknown) {
        throw await this.failRefund(refund, idempotencyKey, error);
      }

      await this.recordRefund(refund.transactionId, refund.scope, {
        id: stripeRefund.id,
        amount: stripeRefund.amount,
        status: stripeRefund.status,
        reason: stripeRefund.reason ?? 'requested_by_customer',
        note: refund.reason ?? null,
        idempotencyKey,
        refundedAt: refund.refundedAt.toISOString(),
      });
    }

    await this.restockRefundedItems(refund.releasedItems);
  }

  // Stripe turned the refund down: no money moved, so the committed change
  // is undone in a new transaction and the order is as it was. When the
  // outcome is unknown (connection dropped, 5xx) the refund may have gone
  // through, and undoing it could leave the order paid for money that went
  // back — so it stays refunded, unrestocked, and flagged for
  // reconciliation. A charge.refunded webhook confirms it if it landed.
  private async failRefund(
    refund: CommittedRefund,
    idempotencyKey: string,
    error: unknown,
  ): Promise<HttpException> {
    const message = error instanceof Error ? error.message : 'Unknown error';

    if (StripeService.isRequestRejected(error)) {
      try {
        await this.runInTransaction((manager) =>
          this.revertRefund(manager, refund),
        );
      } catch (revertError: unknown) {
        this.logger.error(
          `Stripe refused refund ${idempotencyKey} (${message}) and transaction ` +
            `${refund.transactionId} could not be restored; it needs manual reconciliation`,
          revertError,
        );
        await this.recordRefund(refund.transactionId, refund.scope, {
          status: 'failed',
          error: message,
          idempotencyKey,
          needsManualReconciliation: true,
          failedAt: new Date().toISOString(),
        });
      }
      return new BadRequestException(`Refund failed: ${message}`);
    }

    this.logger.error(
      `Refund ${idempotencyKey} of transaction ${refund.transactionId} has an ` +
        `unknown outcome (${message}); kept as refunded, needs manual reconciliation`,
    );
    await this.recordRefund(refund.transactionId, refund.scope, {
      status: 'unknown',
      error: message,
      amount: Math.round(refund.amount * 100),
      idempotencyKey,
      needsManualReconciliation: true,
      unrestockedItemIds: refund.releasedItems.map((item) => item.id),
      failedAt: new Date().toISOString(),
    });
    return new HttpException(
      `Refund was sent to Stripe but not confirmed (${message}); it has been flagged for reconciliation`,
      HttpStatus.BAD_GATEWAY,
    );
  }

  // Undo a committed refund Stripe refused. Released lines go back to paid
  // (a paid order's unshipped lines always are) — their stock was never
  // restored, so there is none to take back.
  private async revertRefund(
    manager: EntityManager,
    refund: CommittedRefund,
  ): Promise<void> {
    const current = await this.lockTransaction(manager, refund.transactionId);
    if (!current) return;

    const reopensOrder =
      refund.closedOrder && current.paymentStatus === PaymentStatus.REFUNDED;
    await manager.update(Transaction, refund.transactionId, {
      refundedAmount: this.roundMoney(
        Math.max(0, current.refundedAmount - refund.amount),
      ),
      ...(reopensOrder ? { paymentStatus: PaymentStatus.PAID } : {}),
      ...(reopensOrder && refund.replacedCancellationReason
        ? {
            cancellationReason:
              refund.replacedCancellationReason.previous ?? (() => 'NULL'),
          }
        : {}),
    });

    if (refund.releasedItems.length) {
      await manager.update(
        TransactionItem,
        {
          id: In(refund.releasedItems.map((item) => item.id)),
          status: ItemStatus.CANCELLED,
        },
        { status: ItemStatus.PAID, refundedAt: null, refundAmount: null },
      );
    }
    if (refund.stampedItemIds.length) {
      await manager.update(
        TransactionItem,
        { id: In(refund.stampedItemIds) },
        { refundedAt: null, refundAmount: null },
      );
    }
  }

  // Never throws: the money is already back, and a listing short of stock
  // costs nobody money. A failure is logged for a manual fix.
  private async restockRefundedItems(items: ReleasedItem[]): Promise<void> {
    if (!items.length) return;
    try {
      await this.runInTransaction((manager) =>
        this.restoreStock(manager, items, true),
      );
      await this.invalidateProductCaches(items);
    } catch (error) {
      this.logger.error(
        `Items ${items.map((item) => item.id).join(', ')} were refunded and ` +
          `cancelled but their stock was not restored; restock the listings by hand:`,
        error,
      );
    }
  }

  // Records a refund's outcome under paymentMetadata.refunds[scope]. Never
  // throws: it runs after the money moved, and the refund columns already
  // hold the state.
  private async recordRefund(
    transactionId: string,
    scope: string,
    entry: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.runInTransaction((manager) =>
        this.updatePaymentMetadata(manager, transactionId, (metadata) => ({
          ...metadata,
          refunds: { ...this.asRecord(metadata.refunds), [scope]: entry },
        })),
      );
    } catch (error) {
      this.logger.error(
        `Could not record refund ${scope} of transaction ${transactionId}:`,
        error,
      );
    }
  }

  private isTransactionOwner(
    transaction: Transaction,
    requesterId: string,
  ): boolean {
    if (transaction.buyerId === requesterId) {
      return true;
    }

    return transaction.items?.some((item) => item.sellerId === requesterId);
  }

  async cancelTransaction(
    id: string,
    userId: string,
    reason?: string,
  ): Promise<Transaction> {
    const transaction = await this.findOne(id, userId);

    // Only buyer can cancel, and only if not yet shipped
    if (transaction.buyerId !== userId) {
      throw new ForbiddenException(
        'Only the buyer can cancel this transaction',
      );
    }

    if (
      ![PaymentStatus.PENDING, PaymentStatus.PAID].includes(
        transaction.paymentStatus,
      )
    ) {
      throw new BadRequestException(
        'Transaction cannot be cancelled at this stage',
      );
    }

    // Items already handed to a courier cannot be silently cancelled
    const hasShippedItems = transaction.items?.some((item) =>
      [ItemStatus.SHIPPED, ItemStatus.DELIVERED].includes(item.status),
    );
    if (hasShippedItems) {
      throw new BadRequestException(
        'Transaction cannot be cancelled: one or more items have already been shipped',
      );
    }

    const isPaidCancellation = transaction.paymentStatus === PaymentStatus.PAID;
    if (isPaidCancellation && !transaction.paymentIntentId) {
      throw new BadRequestException(
        'Cannot cancel a paid transaction without payment intent ID',
      );
    }

    // The lines this cancellation takes back; ones already cancelled (or
    // refunded on their own) stay as they are
    const cancellable = transaction.items.filter(
      (item) =>
        [ItemStatus.PENDING, ItemStatus.PAID].includes(item.status) &&
        !item.refundedAt,
    );

    if (isPaidCancellation) {
      const refund = await this.runInTransaction((manager) =>
        this.commitOrderRefund(manager, id, {
          reason,
          expectedItems: cancellable,
        }),
      );
      await this.settleRefund(refund);
      return this.findOne(id, userId);
    }

    // Unpaid: no money to return, so the stock comes back in the same
    // transaction as the status change
    const releasedItems = await this.runInTransaction(async (manager) => {
      // Atomic status guard: if it affects 0 rows another flow (payment,
      // expiry) already changed the order
      const updateResult = await manager.update(
        Transaction,
        { id, paymentStatus: PaymentStatus.PENDING },
        { paymentStatus: PaymentStatus.CANCELLED, cancellationReason: reason },
      );
      if (!updateResult.affected) {
        throw new BadRequestException(
          'Transaction is no longer cancellable in its current state',
        );
      }

      const changed = await this.updateOpenItems(
        manager,
        { transactionId: id, statuses: [ItemStatus.PENDING, ItemStatus.PAID] },
        { status: ItemStatus.CANCELLED },
      );
      this.assertEveryItemChanged(changed, cancellable);

      // An unpaid order only held its listings; it never sold them out
      await this.restoreStock(manager, changed, false);
      return changed;
    });
    await this.invalidateProductCaches(releasedItems);

    // The buyer may already hold this order's intent; cancel it so nobody
    // can pay for an order that no longer exists (a payment that still
    // lands is refunded as orphaned)
    if (transaction.paymentIntentId) {
      await this.cancelPaymentIntentQuietly(
        transaction.paymentIntentId,
        `cancelled transaction ${id}`,
      );
    }
    return this.findOne(id, userId);
  }

  // Buyer cancels one line of a paid order before it ships: the line is
  // cancelled, its price refunded and its stock restored. Unpaid orders
  // are cancelled as a whole (DELETE /transaction/:id).
  async cancelTransactionItem(
    itemId: string,
    buyerId: string,
    reason?: string,
  ): Promise<Transaction> {
    const item = await this.transactionItemRepository.findOne({
      where: { id: itemId },
      relations: ['transaction'],
    });
    if (!item) {
      throw new NotFoundException('Transaction item not found');
    }
    if (item.transaction.buyerId !== buyerId) {
      throw new ForbiddenException('Only the buyer can cancel this item');
    }
    if (item.transaction.paymentStatus === PaymentStatus.PENDING) {
      throw new BadRequestException(
        'Unpaid orders are cancelled as a whole, not item by item',
      );
    }
    if (item.transaction.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException(
        `Cannot cancel items on a transaction that is ${item.transaction.paymentStatus}`,
      );
    }
    if (item.status !== ItemStatus.PAID) {
      throw new BadRequestException(
        [ItemStatus.SHIPPED, ItemStatus.DELIVERED].includes(item.status)
          ? 'Item cannot be cancelled: it has already been shipped'
          : `Item cannot be cancelled while ${item.status}`,
      );
    }

    await this.refundItem(item, { cancel: true, reason });
    return this.findOne(item.transactionId, buyerId);
  }

  // Admin refund of one line at any stage. An unshipped line is cancelled
  // and restocked; a shipped or delivered one keeps its status (the goods
  // left the seller) and only records the refund.
  async refundTransactionItem(
    itemId: string,
    adminId: string,
    reason?: string,
  ): Promise<Transaction> {
    const item = await this.transactionItemRepository.findOne({
      where: { id: itemId },
      relations: ['transaction'],
    });
    if (!item) {
      throw new NotFoundException('Transaction item not found');
    }
    if (item.transaction.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException(
        'Only items of paid transactions can be refunded',
      );
    }
    if (item.refundedAt) {
      throw new BadRequestException('Item has already been refunded');
    }
    if (
      ![ItemStatus.PAID, ItemStatus.SHIPPED, ItemStatus.DELIVERED].includes(
        item.status,
      )
    ) {
      throw new BadRequestException(
        `Item cannot be refunded while ${item.status}`,
      );
    }

    await this.refundItem(item, {
      cancel: item.status === ItemStatus.PAID,
      reason,
    });
    return this.findOne(item.transactionId, adminId, UserRole.ADMIN);
  }

  async updateTransactionItem(
    itemId: string,
    sellerId: string,
    updateItemDto: UpdateTransactionItemDto,
  ): Promise<TransactionItem | null> {
    const item = await this.transactionItemRepository.findOne({
      where: { id: itemId },
      relations: ['transaction', 'seller'],
    });

    if (!item) {
      throw new NotFoundException('Transaction item not found');
    }

    // Only the seller can update their items
    if (item.sellerId !== sellerId) {
      throw new ForbiddenException('You can only update your own items');
    }

    // Fulfillment only runs while the money is still in place. An admin
    // refund leaves items PAID, so without this guard a seller could keep
    // shipping — and accrue payout — on an order that was already refunded.
    if (
      item.transaction &&
      item.transaction.paymentStatus !== PaymentStatus.PAID
    ) {
      throw new BadRequestException(
        `Cannot update items on a transaction that is ${item.transaction.paymentStatus}`,
      );
    }

    // Sellers only hand items to the carrier. DELIVERED is confirmed by the
    // carrier flow / auto-completion (a seller must not decide their own
    // payout milestone); cancellations go through the transaction flows.
    if (updateItemDto.status) {
      if (updateItemDto.status !== ItemStatus.SHIPPED) {
        throw new BadRequestException(
          'Sellers can only mark items as shipped; delivery is confirmed automatically',
        );
      }
      this.validateItemStatusTransition(item.status, updateItemDto.status);

      // A disputed charge can still be reversed by the buyer's bank, so
      // shipping now risks losing the goods as well as the money. The hold
      // lasts while the dispute is recorded: charge.dispute.closed is not
      // handled yet, so an admin resolves the order (e.g. refunds it).
      if (
        this.parsePaymentMetadata(item.transaction?.paymentMetadata).dispute
      ) {
        throw new BadRequestException(
          'Shipping is on hold: the payment for this order is disputed',
        );
      }
    }

    // shippedAt is always stamped here, never taken from the request: a
    // client-supplied timestamp could be backdated past AUTO_DELIVER_DAYS to
    // make autoDeliverShippedItems close the order immediately.
    const updateData: QueryDeepPartialEntity<TransactionItem> = {
      ...updateItemDto,
    };
    if (updateItemDto.status === ItemStatus.SHIPPED) {
      updateData.shippedAt = new Date();
    }

    // The checks above ran on a read. The write repeats them — the item
    // still in the status it was validated from, the order still paid — so
    // a seller acting on a stale page cannot ship an item the buyer just
    // cancelled or an order an admin just refunded.
    const updateResult = await this.transactionItemRepository
      .createQueryBuilder()
      .update(TransactionItem)
      .set(updateData)
      .where('id = :itemId', { itemId })
      .andWhere('status = :currentStatus', { currentStatus: item.status })
      .andWhere(
        `EXISTS (SELECT 1 FROM "transaction" parent WHERE parent.id = "transaction_item"."transactionId" AND parent."paymentStatus" = :paidStatus)`,
        { paidStatus: PaymentStatus.PAID },
      )
      .execute();
    if (!updateResult.affected) {
      throw new BadRequestException(
        'Item can no longer be updated in its current state',
      );
    }

    return this.transactionItemRepository.findOne({
      where: { id: itemId },
      relations: ['transaction', 'product', 'seller'],
    });
  }

  // Get sale items for a seller with filtering
  async getSaleItems(
    sellerId: string,
    query: TransactionQueryDto,
  ): Promise<{
    data: TransactionItem[];
    total: number;
    page: number;
    limit: number;
  }> {
    const queryBuilder = this.transactionItemRepository
      .createQueryBuilder('item') // Alias 'item' for TransactionItem
      .leftJoinAndSelect('item.transaction', 'transaction') // Join with Transaction entity
      .leftJoinAndSelect('item.product', 'product') // Join with Product entity
      .leftJoinAndSelect('transaction.buyer', 'buyer') // Join with Buyer entity
      // The seller's own lines of each order, to price it from those alone
      .leftJoinAndSelect(
        'transaction.items',
        'sellerItems',
        'sellerItems.sellerId = :sellerId',
        { sellerId },
      )
      .where('item.sellerId = :sellerId', { sellerId }); // Filter by sellerId

    // Apply filters
    if (query.itemStatus) {
      queryBuilder.andWhere('item.status = :itemStatus', {
        itemStatus: query.itemStatus,
      });
    }

    if (query.fromDate) {
      queryBuilder.andWhere('transaction.createdAt >= :fromDate', {
        fromDate: query.fromDate,
      });
    }

    if (query.toDate) {
      queryBuilder.andWhere('transaction.createdAt <= :toDate', {
        toDate: query.toDate,
      });
    }

    // Pagination
    const limit = query.limit || 10;
    const page = query.page || 1;
    const skip = (page - 1) * limit;

    queryBuilder.skip(skip).take(limit);
    queryBuilder.orderBy('transaction.createdAt', 'DESC');

    const [data, total] = await queryBuilder.getManyAndCount();

    return {
      // The requester is the seller here: keep their own record, trim the
      // buyer to a display identity (shipping contact is on the transaction)
      // and the order to the seller's view of it
      data: data.map(
        (item) =>
          ({
            ...this.withRefundAmount(item),
            transaction: item.transaction
              ? ({
                  ...item.transaction,
                  ...this.sellerViewOf(
                    item.transaction,
                    item.transaction.items ?? [item],
                  ),
                  // Joined only to price the order: the row keeps its shape
                  items: undefined,
                  buyer: this.toPublicUser(item.transaction.buyer) as User,
                } as unknown as Transaction)
              : item.transaction,
          }) as TransactionItem,
      ),
      total,
      page,
      limit,
    };
  }

  // Create a payment intent for a transaction
  async createPaymentIntent(
    createPaymentIntentDto: CreatePaymentIntentDto,
    requesterId: string,
  ): Promise<{ clientSecret: string | null; transactionId: string }> {
    // Needs the raw entity: the buyer's Stripe customer id and email are
    // stripped from sanitized responses
    const transaction = await this.findOneEntity(
      createPaymentIntentDto.transactionId,
    );
    this.validateBuyerPaymentAccess(transaction, requesterId);

    // Check if transaction is pending
    if (transaction.paymentStatus !== PaymentStatus.PENDING) {
      throw new BadRequestException('Transaction is not in pending state');
    }
    // Past expiresAt the order is only waiting for the expiry sweep; a
    // payment started now would land on an expired order and be refunded
    if (
      transaction.expiresAt &&
      transaction.expiresAt.getTime() <= Date.now()
    ) {
      throw new BadRequestException('Transaction has expired');
    }

    try {
      const amountInCents = Math.round(transaction.totalAmount * 100);

      // Hand out the order's current intent again while it can still be
      // paid. A new intent per request would leave several live ones for one
      // order, and paying an older one gets it refunded as superseded.
      const current = await this.retrieveCurrentIntent(transaction);
      if (current && BUSY_INTENT_STATUSES.includes(current.status)) {
        // Replacing it now would make that payment look superseded
        throw new BadRequestException(
          'A payment for this order is already being processed',
        );
      }
      const currentIsLive =
        !!current && REUSABLE_INTENT_STATUSES.includes(current.status);
      if (current && currentIsLive && current.amount === amountInCents) {
        return {
          clientSecret: current.client_secret,
          transactionId: transaction.id,
        };
      }

      const createIntent = (customerId: string) =>
        this.stripeService.createPaymentIntent({
          amount: amountInCents,
          customerId,
          metadata: {
            transactionId: transaction.id,
            buyerId: transaction.buyer.id,
          },
          description: `Order #${transaction.id.slice(-8)} - ${transaction.items.length} items`,
          // Same order, same intent being replaced, same customer: a retried
          // request gets the intent the first one created. Replacing a dead
          // intent or a vanished customer gives a new key, so a new intent.
          idempotencyKey: `pi-${transaction.id}-${transaction.paymentIntentId ?? 'none'}-${customerId}`,
        });

      //create or get stripe customer
      const stripeCustomerId =
        transaction.buyer.stripeCustomerId ||
        (await this.saveNewStripeCustomer(transaction.buyer));

      //create payment intent
      const paymentIntent = await createIntent(stripeCustomerId).catch(
        async (error: unknown) => {
          // A customer id only exists in the Stripe account that issued it.
          // Once the saved one is gone (the secret key moved to another
          // account, or the customer was deleted), every checkout for this
          // buyer would fail — so replace it and try once more.
          if (!StripeService.isMissingCustomerError(error)) {
            throw error;
          }
          this.logger.warn(
            `Stripe customer ${stripeCustomerId} of user ${transaction.buyer.id} no longer exists; replacing it`,
          );
          return createIntent(
            await this.saveNewStripeCustomer(transaction.buyer),
          );
        },
      );

      // Record the intent only while the order is still unpaid. The status
      // check above ran before the Stripe calls, and a payment for an earlier
      // intent can be confirmed in the meantime. Overwriting that paid
      // intent's id would make its webhook look orphaned: it would be
      // refunded while the order stayed PAID.
      const saved = await this.transactionRepository.update(
        { id: transaction.id, paymentStatus: PaymentStatus.PENDING },
        { paymentIntentId: paymentIntent.id },
      );
      if (!saved.affected) {
        // Nobody received this intent's client secret, but cancel it so it
        // can never be confirmed
        await this.stripeService
          .cancelPaymentIntent(paymentIntent.id)
          .catch((cancelError: unknown) => {
            this.logger.warn(
              `Could not cancel unused payment intent ${paymentIntent.id}: ${
                cancelError instanceof Error
                  ? cancelError.message
                  : 'unknown error'
              }`,
            );
          });
        throw new BadRequestException('Transaction is no longer pending');
      }

      // The replaced intent could still be paid (its amount no longer
      // matched); a payment there would only be refunded as superseded
      if (current && currentIsLive) {
        await this.cancelPaymentIntentQuietly(
          current.id,
          `transaction ${transaction.id} (replaced)`,
        );
      }

      return {
        clientSecret: paymentIntent.client_secret,
        transactionId: transaction.id,
      };
    } catch (error: unknown) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new BadRequestException(
        `Payment intent creation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  // The order's stored intent; null when there is none or Stripe no longer
  // has it (a key from another Stripe account, or deleted)
  private async retrieveCurrentIntent(
    transaction: Transaction,
  ): Promise<Stripe.PaymentIntent | null> {
    if (!transaction.paymentIntentId) return null;
    try {
      return await this.stripeService.retrievePaymentIntent({
        paymentIntentId: transaction.paymentIntentId,
      });
    } catch (error: unknown) {
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === 'resource_missing'
      ) {
        return null;
      }
      throw error;
    }
  }

  // Best-effort: Stripe refuses to cancel an intent that already succeeded
  // or was cancelled, and a payment that still lands is refunded as orphaned
  private async cancelPaymentIntentQuietly(
    paymentIntentId: string,
    context: string,
  ): Promise<void> {
    try {
      await this.stripeService.cancelPaymentIntent(paymentIntentId);
    } catch (error: unknown) {
      this.logger.warn(
        `Could not cancel payment intent ${paymentIntentId} of ${context}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  // Create a Stripe customer for the buyer and save its id on their user row
  private async saveNewStripeCustomer(buyer: User): Promise<string> {
    const stripeCustomer = await this.stripeService.createCustomer({
      email: buyer.email,
      name: buyer.name,
      phone: buyer.phone,
      metadata: { userId: buyer.id },
    });
    await this.userRepository.update(buyer.id, {
      stripeCustomerId: stripeCustomer.id,
    });
    return stripeCustomer.id;
  }

  // Confirm a payment
  async confirmPayment(
    transactionId: string,
    paymentIntentId: string,
    requesterId: string,
    // paymentMetadata?: any,
  ): Promise<Transaction> {
    // Find the transaction
    const transaction = await this.findOne(transactionId, requesterId);
    this.validateBuyerPaymentAccess(transaction, requesterId);

    return this.finalizePayment(transaction, paymentIntentId);
  }

  // Confirm payment from trusted Stripe webhook.
  //
  // Every permanent condition must resolve without throwing: a 4xx/5xx here
  // makes Stripe retry the same event for days, and the underlying charge is
  // real money that would sit unreconciled the whole time.
  async confirmPaymentFromWebhook(
    transactionId: string,
    paymentIntentId: string,
  ): Promise<void> {
    const transaction = await this.findOne(transactionId);

    // Already applied — Stripe is redelivering an event we handled.
    if (
      transaction.paymentStatus === PaymentStatus.PAID &&
      transaction.paymentIntentId === paymentIntentId
    ) {
      return;
    }

    // The charge succeeded but there is nothing valid to apply it to: the
    // order expired or was cancelled before the event landed (the buyer pays
    // seconds before expirePendingTransactions runs), or this intent was
    // superseded by a newer one. Refund rather than keep money for an order
    // that does not exist.
    if (
      transaction.paymentStatus !== PaymentStatus.PENDING ||
      transaction.paymentIntentId !== paymentIntentId
    ) {
      await this.refundOrphanedPayment(transaction, paymentIntentId);
      return;
    }

    await this.finalizePayment(transaction, paymentIntentId);
  }

  // Refund a payment that arrived for an order that can no longer accept it.
  // Deliberately never throws: the caller is a webhook, and retrying would
  // either repeat a refund that already succeeded or loop forever. A refund
  // we could not issue is recorded on the transaction and logged at error
  // level for manual reconciliation.
  private async refundOrphanedPayment(
    transaction: Transaction,
    paymentIntentId: string,
  ): Promise<void> {
    this.logger.error(
      `Payment ${paymentIntentId} succeeded for transaction ${transaction.id} ` +
        `which is ${transaction.paymentStatus} (stored intent: ${
          transaction.paymentIntentId ?? 'none'
        }); refunding automatically`,
    );

    try {
      // One full refund per orphaned intent: a redelivered event gets the
      // same refund back instead of a second attempt
      const refund = await this.stripeService.createRefund({
        paymentId: paymentIntentId,
        reason: 'requested_by_customer',
        metadata: { transactionId: transaction.id, scope: 'orphaned-payment' },
        idempotencyKey: `orphan-refund-${paymentIntentId}`,
      });

      await this.transactionRepository.update(transaction.id, {
        paymentMetadata: JSON.stringify({
          ...this.parsePaymentMetadata(transaction.paymentMetadata),
          orphanedPaymentRefund: {
            paymentIntentId,
            refundId: refund.id,
            amount: refund.amount,
            status: refund.status,
            refundedAt: new Date().toISOString(),
          },
        }),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(
        `Automatic refund of orphaned payment ${paymentIntentId} failed: ${message}. ` +
          `This charge needs manual reconciliation.`,
      );

      await this.transactionRepository
        .update(transaction.id, {
          paymentMetadata: JSON.stringify({
            ...this.parsePaymentMetadata(transaction.paymentMetadata),
            orphanedPaymentRefund: {
              paymentIntentId,
              status: 'failed',
              error: message,
              needsManualReconciliation: true,
              failedAt: new Date().toISOString(),
            },
          }),
        })
        .catch((dbError: unknown) => {
          this.logger.error(
            `Could not record failed orphan refund for ${transaction.id}:`,
            dbError,
          );
        });
    }
  }

  // charge.refunded is the source of truth for refunds made outside the app
  // (the Stripe dashboard). The app's own refunds commit refundedAmount
  // before calling Stripe, so their events find nothing new. A full refund
  // closes the order like an admin refund; a partial one is recorded, but
  // which line it was for is unknown, so the items stay as they are.
  // Permanent conditions resolve without throwing (see
  // confirmPaymentFromWebhook).
  async reconcileChargeRefund(charge: {
    chargeId: string;
    paymentIntentId: string;
    // Cumulative, in the smallest currency unit
    amountRefunded: number;
    fullyRefunded: boolean;
  }): Promise<void> {
    const transaction = await this.transactionRepository.findOne({
      where: { paymentIntentId: charge.paymentIntentId },
    });
    if (!transaction) {
      // e.g. the refund of an orphaned payment whose intent was superseded
      this.logger.log(
        `charge.refunded for ${charge.paymentIntentId} matches no transaction`,
      );
      return;
    }

    let releasedItems: ReleasedItem[] = [];
    await this.runInTransaction(async (manager) => {
      const current = await this.lockTransaction(manager, transaction.id);
      if (!current) return;

      const refundedCents = charge.amountRefunded;
      const recordedCents = Math.round(current.refundedAmount * 100);
      const refundedAt = new Date();

      if (
        current.paymentStatus === PaymentStatus.PAID &&
        charge.fullyRefunded
      ) {
        await manager.update(
          Transaction,
          { id: current.id, paymentStatus: PaymentStatus.PAID },
          {
            paymentStatus: PaymentStatus.REFUNDED,
            refundedAmount: refundedCents / 100,
            ...(current.cancellationReason
              ? {}
              : { cancellationReason: 'Refunded in Stripe' }),
          },
        );
        releasedItems = await this.updateOpenItems(
          manager,
          {
            transactionId: current.id,
            statuses: [ItemStatus.PENDING, ItemStatus.PAID],
          },
          {
            status: ItemStatus.CANCELLED,
            refundedAt,
            refundAmount: () => '"totalPrice"',
          },
        );
        await this.updateOpenItems(
          manager,
          {
            transactionId: current.id,
            statuses: [ItemStatus.SHIPPED, ItemStatus.DELIVERED],
          },
          { refundedAt, refundAmount: () => '"totalPrice"' },
        );
        // The money is already back, so the stock returns right away
        await this.restoreStock(manager, releasedItems, true);
      } else if (
        [PaymentStatus.PAID, PaymentStatus.REFUNDED].includes(
          current.paymentStatus,
        ) &&
        refundedCents > recordedCents
      ) {
        await manager.update(Transaction, current.id, {
          refundedAmount: refundedCents / 100,
        });
      } else {
        // Already counted, or an order that never kept the money (the
        // orphaned-payment refund records itself)
        return;
      }

      this.logger.warn(
        `Refund made outside the app on transaction ${current.id}: ` +
          `${refundedCents} of the charge is refunded, ${recordedCents} was recorded` +
          (charge.fullyRefunded ? '' : ' (partial: items left unchanged)'),
      );
      await this.updatePaymentMetadata(manager, current.id, (metadata) => ({
        ...metadata,
        externalRefunds: [
          ...(Array.isArray(metadata.externalRefunds)
            ? (metadata.externalRefunds as unknown[])
            : []),
          {
            chargeId: charge.chargeId,
            amountRefunded: refundedCents,
            previouslyRecorded: recordedCents,
            fullyRefunded: charge.fullyRefunded,
            recordedAt: refundedAt.toISOString(),
          },
        ],
      }));
    });
    await this.invalidateProductCaches(releasedItems);
  }

  // charge.dispute.created: the buyer's bank is pulling the charge back.
  // Recorded on the order as paymentMetadata.dispute and logged at error
  // level for an admin. While it is recorded, sellers cannot mark the
  // order's items shipped (updateTransactionItem) and the ship-by cron
  // leaves it alone; charge.dispute.closed is not handled yet, so the hold
  // stays until an admin resolves the order.
  async recordDispute(dispute: {
    disputeId: string;
    chargeId: string;
    paymentIntentId: string;
    amount: number;
    reason: string;
    status: string;
    created: number;
  }): Promise<void> {
    const transaction = await this.transactionRepository.findOne({
      where: { paymentIntentId: dispute.paymentIntentId },
    });
    this.logger.error(
      `Payment dispute ${dispute.disputeId} (${dispute.reason}, ${dispute.amount}) ` +
        `opened on payment ${dispute.paymentIntentId}` +
        (transaction
          ? ` of transaction ${transaction.id}; shipping is on hold`
          : ', which matches no transaction'),
    );
    if (!transaction) return;

    await this.runInTransaction((manager) =>
      this.updatePaymentMetadata(manager, transaction.id, (metadata) => ({
        ...metadata,
        dispute: {
          id: dispute.disputeId,
          chargeId: dispute.chargeId,
          amount: dispute.amount,
          reason: dispute.reason,
          status: dispute.status,
          openedAt: new Date(dispute.created * 1000).toISOString(),
        },
      })),
    );
  }

  private parsePaymentMetadata(raw?: string): Record<string, unknown> {
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  // Read-modify-write under the row lock, so concurrent writers (two item
  // refunds, a dispute) never overwrite each other's keys with a stale copy
  private async updatePaymentMetadata(
    manager: EntityManager,
    transactionId: string,
    change: (metadata: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const current = await this.lockTransaction(manager, transactionId);
    if (!current) return;
    await manager.update(Transaction, transactionId, {
      paymentMetadata: JSON.stringify(
        change(this.parsePaymentMetadata(current.paymentMetadata)),
      ),
    });
  }

  // Refund flows lock the order row before touching its items, so refunds
  // of the same order run one after another and always in the same lock
  // order (no deadlocks). Needs an open transaction.
  private lockTransaction(
    manager: EntityManager,
    id: string,
  ): Promise<Transaction | null> {
    return manager.findOne(Transaction, {
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
  }

  // UPDATE … RETURNING over lines not yet refunded: callers act on the rows
  // this statement changed, never on what an earlier read said they were
  private async updateOpenItems(
    manager: EntityManager,
    where: {
      transactionId?: string;
      itemIds?: string[];
      statuses: ItemStatus[];
    },
    set: QueryDeepPartialEntity<TransactionItem>,
  ): Promise<ReleasedItem[]> {
    const query = manager
      .createQueryBuilder()
      .update(TransactionItem)
      .set(set)
      .where('status IN (:...statuses)', { statuses: where.statuses })
      .andWhere('"refundedAt" IS NULL');
    if (where.transactionId) {
      query.andWhere('"transactionId" = :transactionId', {
        transactionId: where.transactionId,
      });
    }
    if (where.itemIds) {
      query.andWhere('id IN (:...itemIds)', { itemIds: where.itemIds });
    }

    const result = await query
      .returning(['id', 'productId', 'sellerId', 'quantity'])
      .execute();
    return ((result.raw ?? []) as ReleasedItem[]).map((row) => ({
      id: row.id,
      productId: row.productId,
      sellerId: row.sellerId,
      quantity: Number(row.quantity),
    }));
  }

  // Puts cancelled lines' stock back on sale. Lines of a paid order may have
  // sold their listings out, which reopenSoldOut undoes first; an unpaid
  // order only held them.
  private async restoreStock(
    manager: EntityManager,
    items: { productId: string; quantity: number }[],
    reopenSoldOut: boolean,
  ): Promise<void> {
    if (!items.length) return;
    const productIds = items.map((item) => item.productId);
    if (reopenSoldOut) {
      await this.reopenSoldOut(manager, productIds);
    }
    for (const item of items) {
      await manager.increment(
        Product,
        { id: item.productId },
        'quantity',
        item.quantity,
      );
    }
    await this.syncSaleStatus(manager, productIds);
  }

  private async runInTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const result = await work(queryRunner.manager);
      await queryRunner.commitTransaction();
      return result;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private roundMoney(amount: number): number {
    return +amount.toFixed(2);
  }

  private async finalizePayment(
    transaction: Transaction,
    paymentIntentId: string,
  ): Promise<Transaction> {
    // Idempotency: the webhook and the client confirm flow can both fire.
    // If this payment was already applied, succeed instead of erroring so
    // Stripe does not endlessly retry the webhook.
    if (
      transaction.paymentIntentId === paymentIntentId &&
      transaction.paymentStatus === PaymentStatus.PAID
    ) {
      return transaction;
    }

    if (transaction.paymentStatus !== PaymentStatus.PENDING) {
      throw new BadRequestException(
        'Transaction is not in pending state for payment confirmation',
      );
    }

    // Check if the payment intent ID matches
    if (transaction.paymentIntentId !== paymentIntentId) {
      throw new BadRequestException('Payment intent mismatch');
    }

    // Verify with stripe
    const paymentIntent = await this.stripeService.retrievePaymentIntent({
      paymentIntentId,
    });
    // Check if payment succeeded
    if (!paymentIntent || paymentIntent.status !== 'succeeded') {
      throw new BadRequestException('Payment not successful');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Atomically transition from pending -> paid.
      // If this affects 0 rows, another flow (e.g. expiration) already changed
      // it, or a newer payment intent replaced this one after it was read.
      // Matching the intent keeps the stored id equal to the one that paid,
      // so its webhook is recognised as already applied.
      const paidAt = new Date();
      const shipByDeadline = new Date(
        paidAt.getTime() + this.shipByDays * 24 * 60 * 60 * 1000,
      );
      const updateResult = await queryRunner.manager.update(
        Transaction,
        {
          id: transaction.id,
          paymentStatus: PaymentStatus.PENDING,
          paymentIntentId,
        },
        {
          paymentStatus: PaymentStatus.PAID,
          paidAt,
          shipByDeadline,
          paymentMetadata: JSON.stringify({
            id: paymentIntent.id,
            amount: paymentIntent.amount,
            status: paymentIntent.status,
            chargeId: paymentIntent.latest_charge,
            paidAt: paidAt.toISOString(),
          }),
        },
      );

      if (!updateResult.affected) {
        throw new BadRequestException(
          'Transaction is no longer pending and cannot be paid',
        );
      }

      await queryRunner.manager.update(
        TransactionItem,
        { transactionId: transaction.id, status: ItemStatus.PENDING },
        { status: ItemStatus.PAID },
      );

      await queryRunner.commitTransaction();
      await this.settleSaleStatus(transaction.items);
      // Buyer view: the direct confirm path returns this to the buyer, the
      // webhook path discards it
      return this.findOne(transaction.id, transaction.buyerId);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private validateBuyerPaymentAccess(
    transaction: Transaction,
    requesterId: string,
  ): void {
    if (transaction.buyerId !== requesterId) {
      throw new ForbiddenException(
        'Only the buyer can perform payment operations for this transaction',
      );
    }
  }

  // Validate item status transitions
  private validateItemStatusTransition(
    currentStatus: ItemStatus,
    newStatus: ItemStatus,
  ): void {
    const validTransitions: Record<ItemStatus, ItemStatus[]> = {
      [ItemStatus.PENDING]: [
        ItemStatus.PAID,
        ItemStatus.CANCELLED,
        ItemStatus.EXPIRED,
      ],
      [ItemStatus.PAID]: [ItemStatus.SHIPPED, ItemStatus.CANCELLED],
      [ItemStatus.SHIPPED]: [ItemStatus.DELIVERED],
      [ItemStatus.DELIVERED]: [],
      [ItemStatus.CANCELLED]: [],
      [ItemStatus.EXPIRED]: [],
    };

    if (!validTransitions[currentStatus]?.includes(newStatus)) {
      throw new BadRequestException(
        `Invalid item status transition from ${currentStatus} to ${newStatus}`,
      );
    }
  }

  // Get seller statistics
  async getSellerStats(sellerId: string): Promise<{
    totalSales: number;
    totalRevenue: number;
    totalCommission: number;
    pendingOrders: number;
    completedOrders: number;
  }> {
    interface SellerStatsRaw {
      totalSales: string | null;
      totalRevenue: string | null;
      totalCommission: string | null;
      pendingOrders: string | null;
      completedOrders: string | null;
    }

    // Aliases must be quoted so Postgres keeps the camelCase keys.
    //
    // Every figure is gated on the parent transaction actually being paid,
    // not just on the item status. Item status alone counts money that never
    // arrived: `pending` items belong to orders that were never paid, and a
    // refund leaves already-shipped items sitting at shipped/delivered. The
    // payment status is the money truth, so it decides what is a real sale.
    // A refunded line (refundedAt set) is not one either: its money went
    // back, even when the order as a whole is still paid.
    const keptPaid = `transaction.paymentStatus = 'paid' AND item.refundedAt IS NULL`;
    const countsAsSale = `${keptPaid} AND item.status IN ('paid', 'shipped', 'delivered')`;

    const stats: SellerStatsRaw | undefined =
      await this.transactionItemRepository
        .createQueryBuilder('item')
        .leftJoin('item.transaction', 'transaction')
        .select([
          `COUNT(CASE WHEN ${countsAsSale} THEN 1 END) as "totalSales"`,
          `SUM(CASE WHEN ${countsAsSale} THEN item.sellerPayout ELSE 0 END) as "totalRevenue"`,
          `SUM(CASE WHEN ${countsAsSale} THEN item.commissionAmount ELSE 0 END) as "totalCommission"`,
          // Still needs the seller to act, or is on its way to the buyer
          `COUNT(CASE WHEN ${keptPaid} AND item.status IN ('paid', 'shipped') THEN 1 END) as "pendingOrders"`,
          `COUNT(CASE WHEN ${keptPaid} AND item.status = 'delivered' THEN 1 END) as "completedOrders"`,
        ])
        .where('item.sellerId = :sellerId', { sellerId })
        .getRawOne();

    // If no stats found, return default values
    if (!stats) {
      return {
        totalSales: 0,
        totalRevenue: 0,
        totalCommission: 0,
        pendingOrders: 0,
        completedOrders: 0,
      };
    }

    return {
      totalSales: parseInt(stats.totalSales ?? '0') || 0,
      totalRevenue: parseFloat(stats.totalRevenue ?? '0') || 0,
      totalCommission: parseFloat(stats.totalCommission ?? '0') || 0,
      pendingOrders: parseInt(stats.pendingOrders ?? '0') || 0,
      completedOrders: parseInt(stats.completedOrders ?? '0') || 0,
    };
  }

  // Get buyer statistics
  async getBuyerStats(buyerId: string): Promise<{
    totalPurchases: number;
    totalSpent: number;
    pendingOrders: number;
    completedOrders: number;
  }> {
    interface BuyerStatsRaw {
      totalPurchases: string | null;
      totalSpent: string | null;
      pendingOrders: string | null;
      completedOrders: string | null;
    }

    // Aliases must be quoted so Postgres keeps the camelCase keys; only
    // money that actually changed hands counts toward totalSpent, net of
    // what was refunded on orders that are still paid. Order
    // completion is derived from the items (all active items delivered),
    // hence the correlated EXISTS subqueries.
    const notDelivered = `SELECT 1 FROM transaction_item bi WHERE bi."transactionId" = transaction.id AND bi.status NOT IN ('cancelled', 'expired', 'delivered')`;
    const anyDelivered = `SELECT 1 FROM transaction_item bd WHERE bd."transactionId" = transaction.id AND bd.status = 'delivered'`;

    const stats: BuyerStatsRaw | undefined = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select([
        `COUNT(CASE WHEN transaction.paymentStatus NOT IN ('cancelled', 'expired') THEN 1 END) as "totalPurchases"`,
        `SUM(CASE WHEN transaction.paymentStatus = 'paid' THEN transaction.totalAmount - transaction.refundedAmount ELSE 0 END) as "totalSpent"`,
        `COUNT(CASE WHEN transaction.paymentStatus = 'pending' OR (transaction.paymentStatus = 'paid' AND EXISTS (${notDelivered})) THEN 1 END) as "pendingOrders"`,
        `COUNT(CASE WHEN transaction.paymentStatus = 'paid' AND EXISTS (${anyDelivered}) AND NOT EXISTS (${notDelivered}) THEN 1 END) as "completedOrders"`,
      ])
      .where('transaction.buyerId = :buyerId', { buyerId })
      .getRawOne();

    // If no stats found, return default values
    if (!stats) {
      return {
        totalPurchases: 0,
        totalSpent: 0,
        pendingOrders: 0,
        completedOrders: 0,
      };
    }

    return {
      totalPurchases: parseInt(stats.totalPurchases ?? '0') || 0,
      totalSpent: parseFloat(stats.totalSpent ?? '0') || 0,
      pendingOrders: parseInt(stats.pendingOrders ?? '0') || 0,
      completedOrders: parseInt(stats.completedOrders ?? '0') || 0,
    };
  }

  // A listing's status follows its stock through checkout: ACTIVE while units
  // are left, RESERVED while every remaining unit is held by an unpaid order,
  // SOLD once nothing is left and nothing is held. Only ACTIVE and RESERVED
  // listings move — HIDDEN, PENDING_REVIEW, EXPIRED and a SOLD the seller set
  // are someone's decision. Returns the ids whose status changed.
  private async syncSaleStatus(
    manager: EntityManager,
    productIds: string[],
  ): Promise<string[]> {
    const ids = [...new Set(productIds)];
    if (!ids.length) return [];

    const pendingHold = `SELECT 1 FROM transaction_item hold WHERE hold."productId" = product.id AND hold.status = '${ItemStatus.PENDING}'`;
    const move = async (
      fromStatuses: ProductStatus[],
      to: ProductStatus,
      condition: string,
    ): Promise<string[]> => {
      const result = await manager
        .createQueryBuilder()
        .update(Product)
        .set({ status: to })
        .where('id IN (:...ids)', { ids })
        .andWhere('status IN (:...fromStatuses)', { fromStatuses })
        .andWhere(condition)
        .returning('id')
        .execute();
      return (result.raw as { id: string }[]).map((row) => row.id);
    };

    return [
      ...(await move(
        [ProductStatus.RESERVED],
        ProductStatus.ACTIVE,
        'quantity > 0',
      )),
      ...(await move(
        [ProductStatus.ACTIVE],
        ProductStatus.RESERVED,
        `quantity = 0 AND EXISTS (${pendingHold})`,
      )),
      ...(await move(
        [ProductStatus.ACTIVE, ProductStatus.RESERVED],
        ProductStatus.SOLD,
        `quantity = 0 AND NOT EXISTS (${pendingHold})`,
      )),
    ];
  }

  // A paid order's stock is coming back (buyer cancellation or admin refund
  // before shipping), so a listing it sold out goes back on sale. Only SOLD
  // with no stock left qualifies: one the seller marked sold while units
  // remained stays sold. Must run before the stock is restored.
  private async reopenSoldOut(
    manager: EntityManager,
    productIds: string[],
  ): Promise<void> {
    if (!productIds.length) return;
    await manager.update(
      Product,
      { id: In(productIds), status: ProductStatus.SOLD, quantity: 0 },
      { status: ProductStatus.ACTIVE },
    );
  }

  // Runs after the payment commits, never inside it: when two orders hold a
  // listing's last units and pay at the same moment, each transaction still
  // sees the other's items as pending, so neither would mark it SOLD. The
  // one that commits second sees both. Never throws — the money has already
  // moved, and reconcileSaleStatuses repairs a miss.
  private async settleSaleStatus(items: TransactionItem[]): Promise<void> {
    try {
      await this.syncSaleStatus(
        this.dataSource.manager,
        items.map((item) => item.productId),
      );
      await this.invalidateProductCaches(items);
    } catch (error) {
      this.logger.error(
        'Could not update listing status after payment:',
        error,
      );
    }
  }

  // Checkout flows change stock and status behind the product cache; drop
  // the cached copies so the seller's listings and the featured list show it
  // now. Called after commit, so it never throws.
  private async invalidateProductCaches(
    items: { productId: string; sellerId: string }[],
  ): Promise<void> {
    const seen = new Set<string>();
    try {
      for (const { productId, sellerId } of items) {
        if (seen.has(productId)) continue;
        seen.add(productId);
        await this.productCacheService.invalidateProductCache(
          productId,
          sellerId,
        );
      }
    } catch (error) {
      this.logger.warn('Could not invalidate product cache:', error);
    }
  }

  // Safety net for syncSaleStatus: repairs listings the post-payment step
  // missed, and ones bought before listing status followed stock
  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcileSaleStatuses(): Promise<void> {
    try {
      const listings = await this.productRepository.find({
        select: { id: true, sellerId: true },
        where: [
          { status: ProductStatus.RESERVED },
          { status: ProductStatus.ACTIVE, quantity: 0 },
        ],
      });
      const changed = new Set(
        await this.syncSaleStatus(
          this.dataSource.manager,
          listings.map((listing) => listing.id),
        ),
      );
      if (!changed.size) return;

      await this.invalidateProductCaches(
        listings
          .filter((listing) => changed.has(listing.id))
          .map((listing) => ({
            productId: listing.id,
            sellerId: listing.sellerId,
          })),
      );
      this.logger.log(`Updated the sale status of ${changed.size} listings`);
    } catch (error) {
      this.logger.error('Error reconciling listing sale status:', error);
    }
  }

  // Scheduled task to expire pending transactions
  @Cron(CronExpression.EVERY_10_MINUTES)
  async expirePendingTransactions() {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    // Collected here and cancelled after commit so a slow Stripe call never
    // holds the DB transaction open
    const paymentIntentsToCancel: string[] = [];
    const releasedItems: TransactionItem[] = [];

    try {
      // Find expired pending transactions
      const expiredTransactions = await this.transactionRepository.find({
        where: {
          paymentStatus: PaymentStatus.PENDING,
          expiresAt: LessThan(new Date()),
        },
        relations: ['items'],
      });

      for (const transaction of expiredTransactions) {
        // Atomically transition pending -> expired first.
        // If it affects 0 rows, the transaction was already paid/cancelled/expired.
        const expireResult = await queryRunner.manager.update(
          Transaction,
          {
            id: transaction.id,
            paymentStatus: PaymentStatus.PENDING,
            expiresAt: LessThan(new Date()),
          },
          {
            paymentStatus: PaymentStatus.EXPIRED,
            cancellationReason: 'Transaction expired after 30 minutes',
          },
        );

        if (!expireResult.affected) {
          continue;
        }

        if (transaction.paymentIntentId) {
          paymentIntentsToCancel.push(transaction.paymentIntentId);
        }

        // Restore stock for each item
        for (const item of transaction.items) {
          await queryRunner.manager.increment(
            Product,
            { id: item.productId },
            'quantity',
            item.quantity,
          );
        }
        releasedItems.push(...transaction.items);

        // Update items status to expired
        await queryRunner.manager.update(
          TransactionItem,
          { transactionId: transaction.id, status: ItemStatus.PENDING },
          { status: ItemStatus.EXPIRED },
        );
      }
      // RESERVED listings whose hold just lapsed are back on sale
      await this.syncSaleStatus(
        queryRunner.manager,
        releasedItems.map((item) => item.productId),
      );
      // Commit the transaction after all updates
      await queryRunner.commitTransaction();
      await this.invalidateProductCaches(releasedItems);

      if (expiredTransactions.length > 0) {
        this.logger.log(
          `Expired ${expiredTransactions.length} pending transactions`,
        );
      }
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.logger.error('Error expiring transactions:', error);
      return;
    } finally {
      await queryRunner.release();
    }

    // Cancel the Stripe payment intents of expired orders so buyers cannot
    // be charged for a transaction that no longer exists. Best-effort: an
    // intent may already be succeeded/cancelled, which Stripe rejects.
    for (const paymentIntentId of paymentIntentsToCancel) {
      try {
        await this.stripeService.cancelPaymentIntent(paymentIntentId);
      } catch (error) {
        this.logger.warn(
          `Could not cancel payment intent ${paymentIntentId} for expired transaction: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }
  }

  // Fallback delivery confirmation: until carrier tracking integration
  // reports deliveries, items shipped more than AUTO_DELIVER_DAYS ago are
  // assumed delivered so orders cannot sit in transit forever.
  @Cron(CronExpression.EVERY_HOUR)
  async autoDeliverShippedItems() {
    const cutoff = new Date(
      Date.now() - this.autoDeliverDays * 24 * 60 * 60 * 1000,
    );

    try {
      const result = await this.transactionItemRepository.update(
        { status: ItemStatus.SHIPPED, shippedAt: LessThan(cutoff) },
        { status: ItemStatus.DELIVERED, deliveredAt: new Date() },
      );

      if (result.affected) {
        this.logger.log(
          `Auto-delivered ${result.affected} item(s) shipped more than ${this.autoDeliverDays} days ago`,
        );
      }
    } catch (error) {
      this.logger.error('Error auto-delivering shipped items:', error);
    }
  }

  // Ship-by deadline: a line still unshipped after its order's
  // shipByDeadline (stamped at payment, SHIP_BY_DAYS later) is cancelled and
  // refunded through the same path as the buyer's item cancellation, so a
  // seller who never ships cannot sit on the buyer's money. Orders paid
  // before the rule existed have no deadline and are never touched. Never
  // throws; one item failing does not stop the rest.
  @Cron(CronExpression.EVERY_HOUR)
  async cancelOverdueItems(): Promise<void> {
    let overdue: TransactionItem[];
    try {
      overdue = await this.transactionItemRepository.find({
        where: {
          status: ItemStatus.PAID,
          refundedAt: IsNull(),
          transaction: {
            paymentStatus: PaymentStatus.PAID,
            // LessThan never matches NULL, so pre-rule orders are skipped
            shipByDeadline: LessThan(new Date()),
          },
        },
        relations: ['transaction'],
      });
    } catch (error) {
      this.logger.error(
        'Error finding items past the ship-by deadline:',
        error,
      );
      return;
    }

    let cancelled = 0;
    for (const item of overdue) {
      // A disputed order is on hold for an admin, not for the cron
      if (
        this.parsePaymentMetadata(item.transaction?.paymentMetadata).dispute
      ) {
        continue;
      }
      try {
        await this.refundItem(item, {
          cancel: true,
          reason: `Not shipped within ${this.shipByDays} days`,
        });
        cancelled++;
      } catch (error) {
        this.logger.error(
          `Could not cancel item ${item.id} past its ship-by deadline:`,
          error,
        );
      }
    }

    if (cancelled) {
      this.logger.log(
        `Cancelled and refunded ${cancelled} item(s) not shipped within ${this.shipByDays} days`,
      );
    }
  }
}
