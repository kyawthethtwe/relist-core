// src/transaction/transaction.service.ts
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  LessThan,
  MoreThan,
  MoreThanOrEqual,
  QueryRunner,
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
  // expired). Mirrors deriveFulfillmentStatus — keep the two in sync.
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
  // gets a display identity for their counterparties.
  private toTransactionResponse(
    transaction: Transaction,
    viewerId?: string,
    viewerRole?: UserRole,
  ): Transaction {
    const isAdmin = viewerRole === UserRole.ADMIN;

    const items = transaction.items?.map(
      (item) =>
        ({
          ...item,
          seller:
            isAdmin || item.sellerId === viewerId
              ? item.seller
              : (this.toPublicUser(item.seller) as User),
        }) as TransactionItem,
    );

    return {
      ...transaction,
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
  // an admin judgement call): flips paymentStatus under an atomic guard, then
  // issues the Stripe refund inside the same DB transaction so a Stripe
  // failure rolls the flip back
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

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const updateResult = await queryRunner.manager.update(
        Transaction,
        { id: transaction.id, paymentStatus: PaymentStatus.PAID },
        {
          paymentStatus: PaymentStatus.REFUNDED,
          ...(reason ? { cancellationReason: reason } : {}),
        },
      );
      if (!updateResult.affected) {
        throw new BadRequestException(
          'Transaction is no longer refundable in its current state',
        );
      }

      // The money is going back, so anything not yet handed to a carrier is
      // cancelled and its stock returned. Shipped/delivered items keep their
      // status: those goods physically left the seller, and restoring stock
      // for them would resell inventory that no longer exists.
      const releasableItems = (transaction.items ?? []).filter((item) =>
        [ItemStatus.PENDING, ItemStatus.PAID].includes(item.status),
      );

      if (releasableItems.length) {
        await queryRunner.manager.update(
          TransactionItem,
          {
            transactionId: transaction.id,
            status: In([ItemStatus.PENDING, ItemStatus.PAID]),
          },
          { status: ItemStatus.CANCELLED },
        );

        const productIds = releasableItems.map((item) => item.productId);
        await this.reopenSoldOut(queryRunner.manager, productIds);
        for (const item of releasableItems) {
          await queryRunner.manager.increment(
            Product,
            { id: item.productId },
            'quantity',
            item.quantity,
          );
        }
        await this.syncSaleStatus(queryRunner.manager, productIds);
      }

      await this.refundViaStripe(queryRunner, transaction);

      await queryRunner.commitTransaction();
      await this.invalidateProductCaches(releasableItems);
      return this.findOne(transaction.id, viewerId, viewerRole);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  // Issue the Stripe refund and record it in paymentMetadata. Must be called
  // inside an open DB transaction so a failure rolls back the status change.
  private async refundViaStripe(
    queryRunner: QueryRunner,
    transaction: Transaction,
  ): Promise<void> {
    try {
      const refundAmountInCents = Math.round(transaction.totalAmount * 100);
      const refund = await this.stripeService.createRefund({
        paymentId: transaction.paymentIntentId,
        amount: refundAmountInCents > 0 ? refundAmountInCents : undefined,
        reason: 'requested_by_customer',
      });

      await queryRunner.manager.update(Transaction, transaction.id, {
        paymentMetadata: JSON.stringify({
          ...this.parsePaymentMetadata(transaction.paymentMetadata),
          refund: {
            id: refund.id,
            amount: refund.amount,
            status: refund.status,
            reason: refund.reason ?? 'requested_by_customer',
            refundedAt: new Date().toISOString(),
          },
        }),
      });
    } catch (error: unknown) {
      throw new BadRequestException(
        `Refund failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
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

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 1. Cancel/refund transaction with atomic status guard. This must
      // happen before the Stripe refund: if it affects 0 rows another flow
      // already changed the status and no money should move.
      const updateResult = await queryRunner.manager.update(
        Transaction,
        { id, paymentStatus: transaction.paymentStatus },
        {
          paymentStatus: isPaidCancellation
            ? PaymentStatus.REFUNDED
            : PaymentStatus.CANCELLED,
          cancellationReason: reason,
        },
      );

      if (!updateResult.affected) {
        throw new BadRequestException(
          'Transaction is no longer cancellable in its current state',
        );
      }

      // 2. Cancel all items
      await queryRunner.manager.update(
        TransactionItem,
        { transactionId: id },
        { status: ItemStatus.CANCELLED },
      );

      // 3. Restore product stock. Only a paid order can have sold its
      // listings out; a pending one merely held them.
      const productIds = transaction.items.map((item) => item.productId);
      if (isPaidCancellation) {
        await this.reopenSoldOut(queryRunner.manager, productIds);
      }
      for (const item of transaction.items) {
        await queryRunner.manager.increment(
          Product,
          { id: item.productId },
          'quantity',
          item.quantity,
        );
      }
      await this.syncSaleStatus(queryRunner.manager, productIds);

      // 4. Refund inside the DB transaction: if Stripe fails, everything
      // above rolls back and the order stays PAID.
      if (isPaidCancellation && transaction.paymentIntentId) {
        await this.refundViaStripe(queryRunner, transaction);
      }

      await queryRunner.commitTransaction();
      await this.invalidateProductCaches(transaction.items);
      return this.findOne(id, userId);
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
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

    await this.transactionItemRepository.update(itemId, updateData);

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
      data: data.map(
        (item) =>
          ({
            ...item,
            transaction: item.transaction
              ? {
                  ...item.transaction,
                  buyer: this.toPublicUser(item.transaction.buyer) as User,
                }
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

    try {
      const amountInCents = Math.round(transaction.totalAmount * 100);
      const createIntent = (customerId: string) =>
        this.stripeService.createPaymentIntent({
          amount: amountInCents,
          customerId,
          metadata: {
            transactionId: transaction.id,
            buyerId: transaction.buyer.id,
          },
          description: `Order #${transaction.id.slice(-8)} - ${transaction.items.length} items`,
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
      const refund = await this.stripeService.createRefund({
        paymentId: paymentIntentId,
        reason: 'requested_by_customer',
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
      const updateResult = await queryRunner.manager.update(
        Transaction,
        {
          id: transaction.id,
          paymentStatus: PaymentStatus.PENDING,
          paymentIntentId,
        },
        {
          paymentStatus: PaymentStatus.PAID,
          paymentMetadata: JSON.stringify({
            id: paymentIntent.id,
            amount: paymentIntent.amount,
            status: paymentIntent.status,
            chargeId: paymentIntent.latest_charge,
            paidAt: new Date().toISOString(),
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
    const countsAsSale = `transaction.paymentStatus = 'paid' AND item.status IN ('paid', 'shipped', 'delivered')`;

    const stats: SellerStatsRaw | undefined =
      await this.transactionItemRepository
        .createQueryBuilder('item')
        .leftJoin('item.transaction', 'transaction')
        .select([
          `COUNT(CASE WHEN ${countsAsSale} THEN 1 END) as "totalSales"`,
          `SUM(CASE WHEN ${countsAsSale} THEN item.sellerPayout ELSE 0 END) as "totalRevenue"`,
          `SUM(CASE WHEN ${countsAsSale} THEN item.commissionAmount ELSE 0 END) as "totalCommission"`,
          // Still needs the seller to act, or is on its way to the buyer
          `COUNT(CASE WHEN transaction.paymentStatus = 'paid' AND item.status IN ('paid', 'shipped') THEN 1 END) as "pendingOrders"`,
          `COUNT(CASE WHEN transaction.paymentStatus = 'paid' AND item.status = 'delivered' THEN 1 END) as "completedOrders"`,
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
    // money that actually changed hands counts toward totalSpent. Order
    // completion is derived from the items (all active items delivered),
    // hence the correlated EXISTS subqueries.
    const notDelivered = `SELECT 1 FROM transaction_item bi WHERE bi."transactionId" = transaction.id AND bi.status NOT IN ('cancelled', 'expired', 'delivered')`;
    const anyDelivered = `SELECT 1 FROM transaction_item bd WHERE bd."transactionId" = transaction.id AND bd.status = 'delivered'`;

    const stats: BuyerStatsRaw | undefined = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select([
        `COUNT(CASE WHEN transaction.paymentStatus NOT IN ('cancelled', 'expired') THEN 1 END) as "totalPurchases"`,
        `SUM(CASE WHEN transaction.paymentStatus = 'paid' THEN transaction.totalAmount ELSE 0 END) as "totalSpent"`,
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
}
