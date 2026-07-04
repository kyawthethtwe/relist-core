// src/transaction/transaction.service.ts
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  In,
  LessThan,
  MoreThanOrEqual,
  QueryRunner,
  Repository,
} from 'typeorm';
import { Product } from '../products/entities/product.entity';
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
import { Transaction, TransactionStatus } from './entities/transaction.entity';
import { StripeService } from '../stripe/stripe.service';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
@Injectable()
export class TransactionService {
  private readonly logger = new Logger(TransactionService.name);
  // Platform commission as a fraction (e.g. 0.05 = 5%)
  private readonly commissionRate: number;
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
  ) {
    const configured = parseFloat(
      this.configService.get<string>('DEFAULT_COMMISSION_RATE') ?? '',
    );
    this.commissionRate =
      Number.isFinite(configured) && configured >= 0 && configured < 1
        ? configured
        : 0.05;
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

      // 3. Check product availability and stock
      const unavailableProducts = products.filter(
        (product) => !product.isAvailable || product.quantity === 0,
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
        status: TransactionStatus.PENDING,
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

      // 8. Update transaction totals
      await queryRunner.manager.update(Transaction, savedTransaction.id, {
        totalAmount,
        totalCommission,
      });

      await queryRunner.commitTransaction();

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
    if (query.status) {
      queryBuilder.andWhere('transaction.status = :status', {
        status: query.status,
      });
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
      // Per-item fulfillment progress so partial states are visible even
      // though the parent status is a single value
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

    // Validate status transitions
    if (updateTransactionDto.status) {
      if (updateTransactionDto.status === TransactionStatus.PAID) {
        throw new BadRequestException(
          'PAID status is managed by payment confirmation flow',
        );
      }
      if (updateTransactionDto.status === TransactionStatus.CANCELLED) {
        throw new BadRequestException(
          'CANCELLED status is managed by cancel transaction flow',
        );
      }
      if (updateTransactionDto.status === TransactionStatus.EXPIRED) {
        throw new BadRequestException(
          'EXPIRED status is managed by scheduled expiration flow',
        );
      }
      this.validateStatusTransition(
        transaction.status,
        updateTransactionDto.status,
      );

      // REFUNDED must move real money, not just flip a flag
      if (updateTransactionDto.status === TransactionStatus.REFUNDED) {
        return this.refundCompletedTransaction(
          transaction,
          updateTransactionDto.cancellationReason,
          requesterId,
          requesterRole,
        );
      }
    }

    await this.transactionRepository.update(id, updateTransactionDto);
    return this.findOne(id, requesterId, requesterRole);
  }

  // Admin-triggered refund of a completed order: flips the status under an
  // atomic guard, then issues the Stripe refund inside the same DB
  // transaction so a Stripe failure rolls the flip back
  private async refundCompletedTransaction(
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
        { id: transaction.id, status: transaction.status },
        {
          status: TransactionStatus.REFUNDED,
          ...(reason ? { cancellationReason: reason } : {}),
        },
      );
      if (!updateResult.affected) {
        throw new BadRequestException(
          'Transaction is no longer refundable in its current state',
        );
      }

      await this.refundViaStripe(queryRunner, transaction);

      await queryRunner.commitTransaction();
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

      let existingPaymentMetadata: Record<string, unknown> = {};
      if (transaction.paymentMetadata) {
        try {
          const parsed: unknown = JSON.parse(transaction.paymentMetadata);
          if (parsed && typeof parsed === 'object') {
            existingPaymentMetadata = parsed as Record<string, unknown>;
          }
        } catch {
          existingPaymentMetadata = {};
        }
      }

      await queryRunner.manager.update(Transaction, transaction.id, {
        paymentMetadata: JSON.stringify({
          ...existingPaymentMetadata,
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
      ![TransactionStatus.PENDING, TransactionStatus.PAID].includes(
        transaction.status,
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

    const isPaidCancellation = transaction.status === TransactionStatus.PAID;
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
        { id, status: transaction.status },
        {
          status: isPaidCancellation
            ? TransactionStatus.REFUNDED
            : TransactionStatus.CANCELLED,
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

      // 3. Restore product stock
      for (const item of transaction.items) {
        await queryRunner.manager.increment(
          Product,
          { id: item.productId },
          'quantity',
          item.quantity,
        );
      }

      // 4. Refund inside the DB transaction: if Stripe fails, everything
      // above rolls back and the order stays PAID.
      if (isPaidCancellation && transaction.paymentIntentId) {
        await this.refundViaStripe(queryRunner, transaction);
      }

      await queryRunner.commitTransaction();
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

    // Validate status transitions
    if (updateItemDto.status) {
      this.validateItemStatusTransition(item.status, updateItemDto.status);
    }

    // Auto-set timestamps based on status
    const updateData = { ...updateItemDto };
    if (
      updateItemDto.status === ItemStatus.SHIPPED &&
      !updateItemDto.shippedAt
    ) {
      updateData.shippedAt = new Date().toISOString();
    }
    if (
      updateItemDto.status === ItemStatus.DELIVERED &&
      !updateItemDto.deliveredAt
    ) {
      updateData.deliveredAt = new Date().toISOString();
    }

    await this.transactionItemRepository.update(itemId, updateData);

    // Keep the parent transaction status in sync with its items
    await this.syncTransactionStatusFromItems(item.transactionId);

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
    if (query.status) {
      queryBuilder.andWhere('item.status = :status', { status: query.status });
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
    if (transaction.status !== TransactionStatus.PENDING) {
      throw new BadRequestException('Transaction is not in pending state');
    }

    try {
      const amountInCents = Math.round(transaction.totalAmount * 100);

      //create or get stripe customer
      let stripeCustomerId = transaction.buyer.stripeCustomerId;
      if (!stripeCustomerId) {
        const stripeCustomer = await this.stripeService.createCustomer({
          email: transaction.buyer.email,
          name: transaction.buyer.name,
          phone: transaction.buyer.phone,
          metadata: { userId: transaction.buyer.id },
        });
        stripeCustomerId = stripeCustomer.id;

        //save stripe customer id
        await this.userRepository.update(transaction.buyer.id, {
          stripeCustomerId,
        });
      }

      //create payment intent
      const paymentIntent = await this.stripeService.createPaymentIntent({
        amount: amountInCents,
        customerId: stripeCustomerId,
        metadata: {
          transactionId: transaction.id,
          buyerId: transaction.buyer.id,
        },
        description: `Order #${transaction.id.slice(-8)} - ${transaction.items.length} items`,
      });

      //update transaction with payment intent id
      await this.transactionRepository.update(transaction.id, {
        paymentIntentId: paymentIntent.id,
      });

      return {
        clientSecret: paymentIntent.client_secret,
        transactionId: transaction.id,
      };
    } catch (error: unknown) {
      throw new BadRequestException(
        `Payment intent creation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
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

  // Confirm payment from trusted Stripe webhook
  async confirmPaymentFromWebhook(
    transactionId: string,
    paymentIntentId: string,
    // paymentMetadata?: any,
  ): Promise<Transaction> {
    // Find the transaction
    const transaction = await this.findOne(transactionId);

    return this.finalizePayment(transaction, paymentIntentId);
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
      [
        TransactionStatus.PAID,
        TransactionStatus.SHIPPING,
        TransactionStatus.COMPLETED,
      ].includes(transaction.status)
    ) {
      return transaction;
    }

    if (transaction.status !== TransactionStatus.PENDING) {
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
      // If this affects 0 rows, another flow (e.g. expiration) already changed it.
      const updateResult = await queryRunner.manager.update(
        Transaction,
        { id: transaction.id, status: TransactionStatus.PENDING },
        {
          status: TransactionStatus.PAID,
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

  // HELPER METHODS
  private validateStatusTransition(
    currentStatus: TransactionStatus,
    newStatus: TransactionStatus,
  ): void {
    const validTransitions: Record<TransactionStatus, TransactionStatus[]> = {
      [TransactionStatus.PENDING]: [
        TransactionStatus.PAID,
        TransactionStatus.CANCELLED,
        TransactionStatus.EXPIRED,
      ],
      [TransactionStatus.PAID]: [
        TransactionStatus.SHIPPING,
        TransactionStatus.CANCELLED,
      ],
      [TransactionStatus.SHIPPING]: [
        TransactionStatus.COMPLETED,
        TransactionStatus.CANCELLED,
      ],
      [TransactionStatus.COMPLETED]: [TransactionStatus.REFUNDED],
      [TransactionStatus.CANCELLED]: [],
      [TransactionStatus.REFUNDED]: [],
      [TransactionStatus.EXPIRED]: [],
    };

    // Validate the status transition
    if (!validTransitions[currentStatus]?.includes(newStatus)) {
      throw new BadRequestException(
        `Invalid status transition from ${currentStatus} to ${newStatus}`,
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
      // PROCESSING is optional: sellers may ship a paid item directly
      [ItemStatus.PAID]: [
        ItemStatus.PROCESSING,
        ItemStatus.SHIPPED,
        ItemStatus.CANCELLED,
      ],
      [ItemStatus.PROCESSING]: [ItemStatus.SHIPPED, ItemStatus.CANCELLED],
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

  // Derive the parent transaction status from its items' statuses:
  // - every active item delivered            -> COMPLETED
  // - any active item shipped or delivered   -> SHIPPING (partial fulfillment)
  // - otherwise                              -> unchanged
  // Cancelled/expired items are excluded, and the guarded update only moves
  // PAID/SHIPPING transactions so payment and cancellation flows are never
  // overwritten. Per-item detail is exposed via the fulfillment summary.
  private async syncTransactionStatusFromItems(
    transactionId: string,
  ): Promise<void> {
    const items = await this.transactionItemRepository.find({
      where: { transactionId },
    });

    const activeItems = items.filter(
      (item) =>
        ![ItemStatus.CANCELLED, ItemStatus.EXPIRED].includes(item.status),
    );
    if (!activeItems.length) {
      return; // fully cancelled/expired orders are handled by their own flows
    }

    let derivedStatus: TransactionStatus | null = null;
    if (activeItems.every((item) => item.status === ItemStatus.DELIVERED)) {
      derivedStatus = TransactionStatus.COMPLETED;
    } else if (
      activeItems.some((item) =>
        [ItemStatus.SHIPPED, ItemStatus.DELIVERED].includes(item.status),
      )
    ) {
      derivedStatus = TransactionStatus.SHIPPING;
    }

    if (!derivedStatus) {
      return;
    }

    await this.transactionRepository.update(
      {
        id: transactionId,
        status: In([TransactionStatus.PAID, TransactionStatus.SHIPPING]),
      },
      { status: derivedStatus },
    );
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

    // Aliases must be quoted so Postgres keeps the camelCase keys; cancelled
    // and expired items are excluded from sales/revenue totals
    const stats: SellerStatsRaw | undefined =
      await this.transactionItemRepository
        .createQueryBuilder('item')
        .select([
          `COUNT(CASE WHEN item.status NOT IN ('cancelled', 'expired') THEN 1 END) as "totalSales"`,
          `SUM(CASE WHEN item.status NOT IN ('cancelled', 'expired') THEN item.sellerPayout ELSE 0 END) as "totalRevenue"`,
          `SUM(CASE WHEN item.status NOT IN ('cancelled', 'expired') THEN item.commissionAmount ELSE 0 END) as "totalCommission"`,
          `COUNT(CASE WHEN item.status IN ('pending', 'paid', 'processing', 'shipped') THEN 1 END) as "pendingOrders"`,
          `COUNT(CASE WHEN item.status = 'delivered' THEN 1 END) as "completedOrders"`,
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
    // money that actually changed hands counts toward totalSpent
    const stats: BuyerStatsRaw | undefined = await this.transactionRepository
      .createQueryBuilder('transaction')
      .select([
        `COUNT(CASE WHEN transaction.status NOT IN ('cancelled', 'expired') THEN 1 END) as "totalPurchases"`,
        `SUM(CASE WHEN transaction.status IN ('paid', 'shipping', 'completed') THEN transaction.totalAmount ELSE 0 END) as "totalSpent"`,
        `COUNT(CASE WHEN transaction.status IN ('pending', 'paid', 'shipping') THEN 1 END) as "pendingOrders"`,
        `COUNT(CASE WHEN transaction.status = 'completed' THEN 1 END) as "completedOrders"`,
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

  // Scheduled task to expire pending transactions
  @Cron(CronExpression.EVERY_10_MINUTES)
  async expirePendingTransactions() {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    // Collected here and cancelled after commit so a slow Stripe call never
    // holds the DB transaction open
    const paymentIntentsToCancel: string[] = [];

    try {
      // Find expired pending transactions
      const expiredTransactions = await this.transactionRepository.find({
        where: {
          status: TransactionStatus.PENDING,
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
            status: TransactionStatus.PENDING,
            expiresAt: LessThan(new Date()),
          },
          {
            status: TransactionStatus.EXPIRED,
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

        // Update items status to expired
        await queryRunner.manager.update(
          TransactionItem,
          { transactionId: transaction.id, status: ItemStatus.PENDING },
          { status: ItemStatus.EXPIRED },
        );
      }
      // Commit the transaction after all updates
      await queryRunner.commitTransaction();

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
}
