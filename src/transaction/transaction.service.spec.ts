import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import Stripe from 'stripe';
import {
  DataSource,
  In,
  LessThan,
  MoreThan,
  MoreThanOrEqual,
  Repository,
  UpdateResult,
} from 'typeorm';
import { Product, ProductStatus } from '../products/entities/product.entity';
import { ProductCacheService } from '../products/services/product-cache.service';
import { StripeService } from '../stripe/stripe.service';
import {
  AuthProvider,
  User,
  UserRole,
} from '../users/entities/user/user.entity';
import { CreatePaymentIntentDto } from './dto/payment-intent.dto';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import {
  ItemStatus,
  TransactionItem,
} from './entities/transaction-item.entity';
import {
  FulfillmentStatus,
  PaymentStatus,
  Transaction,
} from './entities/transaction.entity';
import { TransactionService } from './transaction.service';

type MockedRepository<T extends object> = Partial<
  Record<keyof Repository<T>, jest.Mock>
>;

const toUpdateResult = (affected: number): UpdateResult =>
  ({ affected }) as UpdateResult;

const makeUser = (overrides: Partial<User> = {}): User =>
  ({
    id: 'buyer-1',
    email: 'buyer@test.com',
    phone: '+660000000',
    avatarUrl: 'https://example.com/avatar.jpg',
    address: {
      street: '123 Main St',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10110',
      country: 'Thailand',
    },
    password: 'hashed',
    name: 'Buyer',
    stripeCustomerId: null,
    provider: AuthProvider.EMAIL,
    role: UserRole.USER,
    products: [],
    favorites: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as User;

const makeProduct = (overrides: Partial<Product> = {}): Product => {
  const seller = makeUser({
    id: 'seller-1',
    email: 'seller@test.com',
    name: 'Seller',
  });

  return {
    id: 'product-1',
    title: 'Mechanical Keyboard',
    description: 'Used keyboard',
    price: 120,
    condition: 'good' as Product['condition'],
    status: 'active' as Product['status'],
    attributes: {},
    location: 'Bangkok',
    latitude: 0,
    longitude: 0,
    sellerId: seller.id,
    seller,
    favoritedBy: [],
    images: [],
    category: undefined as unknown as Product['category'],
    categoryId: 'category-1',
    isNegotiable: false,
    isAvailable: true,
    viewCount: 0,
    favoriteCount: 0,
    quantity: 5,
    originalPrice: 200,
    brand: 'Brand',
    model: 'Model X',
    yearOfPurchase: 2024,
    hasWarranty: false,
    warrantyExpiration: undefined as unknown as Date,
    reasonForSelling: 'Upgrade',
    isUrgentSale: false,
    availableUntil: undefined as unknown as Date,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Product;
};

const makeTransaction = (overrides: Partial<Transaction> = {}): Transaction => {
  const buyer = makeUser();
  return {
    id: 'txn-1',
    buyerId: buyer.id,
    buyer,
    items: [],
    totalAmount: 240,
    totalCommission: 12,
    paymentStatus: PaymentStatus.PENDING,
    cancellationReason: undefined,
    paymentMetadata: undefined as unknown as string,
    paymentIntentId: undefined as unknown as string,
    expiresAt: new Date('2026-01-01T00:30:00.000Z'),
    shippingInstructions: {
      recipientName: 'Buyer',
      phone: '+660000000',
      address: 'Bangkok',
    },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Transaction;
};

const makeTransactionItem = (
  overrides: Partial<TransactionItem> = {},
): TransactionItem => ({
  id: 'item-1',
  transactionId: 'txn-1',
  transaction: undefined as unknown as Transaction,
  productId: 'product-1',
  product: makeProduct(),
  sellerId: 'seller-1',
  seller: makeUser({ id: 'seller-1' }),
  quantity: 2,
  unitPrice: 120,
  totalPrice: 240,
  commissionRate: 0.05,
  commissionAmount: 12,
  sellerPayout: 228,
  status: ItemStatus.PENDING,
  trackingNumber: undefined as unknown as string,
  shippingMethod: undefined as unknown as string,
  shippedAt: undefined as unknown as Date,
  deliveredAt: undefined as unknown as Date,
  calculateAmounts: jest.fn(),
  ...overrides,
});

describe('TransactionService', () => {
  let service: TransactionService;
  let transactionRepository: MockedRepository<Transaction>;
  let transactionItemRepository: MockedRepository<TransactionItem>;
  let productRepository: MockedRepository<Product>;
  let userRepository: MockedRepository<User>;
  let stripeService: {
    createCustomer: jest.Mock;
    createPaymentIntent: jest.Mock;
    retrievePaymentIntent: jest.Mock;
    createRefund: jest.Mock;
    cancelPaymentIntent: jest.Mock;
  };
  let queryRunner: {
    connect: jest.Mock;
    startTransaction: jest.Mock;
    commitTransaction: jest.Mock;
    rollbackTransaction: jest.Mock;
    release: jest.Mock;
    manager: {
      save: jest.Mock;
      update: jest.Mock;
      increment: jest.Mock;
      count: jest.Mock;
      createQueryBuilder: jest.Mock;
    };
  };
  // syncSaleStatus's UPDATE … RETURNING chain, shared by the transaction's
  // manager and dataSource.manager; `execute` resolves the changed rows
  let saleStatusQuery: Record<
    'update' | 'set' | 'where' | 'andWhere' | 'returning' | 'execute',
    jest.Mock
  >;
  let dataSourceManager: { createQueryBuilder: jest.Mock };
  let productCacheService: { invalidateProductCache: jest.Mock };

  beforeEach(async () => {
    saleStatusQuery = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [] }),
    };
    dataSourceManager = {
      createQueryBuilder: jest.fn().mockReturnValue(saleStatusQuery),
    };
    productCacheService = { invalidateProductCache: jest.fn() };
    queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: {
        save: jest.fn(),
        update: jest.fn(),
        increment: jest.fn(),
        // No unpaid orders held by default; the cap has its own test
        count: jest.fn().mockResolvedValue(0),
        createQueryBuilder: jest.fn().mockReturnValue(saleStatusQuery),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionService,
        {
          provide: getRepositoryToken(Transaction),
          useValue: {
            create: jest.fn(),
            find: jest.fn(),
            findOne: jest.fn(),
            update: jest.fn(),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(TransactionItem),
          useValue: {
            create: jest.fn(),
            find: jest.fn(),
            findOne: jest.fn(),
            update: jest.fn(),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Product),
          useValue: {
            find: jest.fn(),
            update: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn(),
            update: jest.fn(),
          },
        },
        {
          provide: StripeService,
          useValue: {
            createCustomer: jest.fn(),
            createPaymentIntent: jest.fn(),
            retrievePaymentIntent: jest.fn(),
            createRefund: jest.fn(),
            cancelPaymentIntent: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: {
            createQueryRunner: jest.fn().mockReturnValue(queryRunner),
            manager: dataSourceManager,
          },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn() },
        },
        {
          provide: ProductCacheService,
          useValue: productCacheService,
        },
      ],
    }).compile();

    service = module.get<TransactionService>(TransactionService);
    transactionRepository = module.get<MockedRepository<Transaction>>(
      getRepositoryToken(Transaction),
    );
    transactionItemRepository = module.get<MockedRepository<TransactionItem>>(
      getRepositoryToken(TransactionItem),
    );
    productRepository = module.get<MockedRepository<Product>>(
      getRepositoryToken(Product),
    );
    userRepository = module.get<MockedRepository<User>>(
      getRepositoryToken(User),
    );
    stripeService = module.get(StripeService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('createTransaction', () => {
    const dto: CreateTransactionDto = {
      items: [{ productId: 'product-1', quantity: 2 }],
      shippingInfo: {
        recipientName: 'Buyer',
        phone: '+660000000',
        address: 'Bangkok',
      },
    };

    it('uses server-side product price and updates stock/totals', async () => {
      const buyer = makeUser({ id: 'buyer-1' });
      const product = makeProduct({ id: 'product-1', price: 355, quantity: 4 });
      const tx = makeTransaction({ id: 'txn-1', buyer, buyerId: buyer.id });
      const savedItem = makeTransactionItem({
        transactionId: tx.id,
        productId: product.id,
        quantity: 2,
        unitPrice: 355,
        totalPrice: 710,
        commissionAmount: 35.5,
      });

      userRepository.findOne?.mockResolvedValue(buyer);
      productRepository.find?.mockResolvedValue([product]);
      transactionRepository.create?.mockReturnValue(tx);
      transactionItemRepository.create?.mockImplementation(
        (payload: TransactionItem): TransactionItem => payload,
      );
      queryRunner.manager.save
        .mockResolvedValueOnce(tx)
        .mockResolvedValueOnce(savedItem);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce({
          ...tx,
          items: [savedItem],
          totalAmount: 710,
          totalCommission: 35.5,
        })
        .mockResolvedValueOnce({
          ...tx,
          items: [savedItem],
          totalAmount: 710,
          totalCommission: 35.5,
        });

      await service.createTransaction(buyer.id, {
        ...dto,
        items: [{ productId: 'product-1', quantity: 2, unitPrice: 1 }] as never,
      });

      expect(transactionItemRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          productId: product.id,
          quantity: 2,
          unitPrice: 355,
        }),
      );
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Product,
        { id: product.id, quantity: MoreThanOrEqual(2) },
        { quantity: expect.any(Function) as unknown as () => string },
      );
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Transaction,
        tx.id,
        {
          totalAmount: 710,
          totalCommission: 35.5,
        },
      );
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    });

    it('fails when buyer does not exist', async () => {
      userRepository.findOne?.mockResolvedValue(null);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow(
        new NotFoundException('Buyer not found'),
      );
      expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    });

    it('fails when one or more products are missing', async () => {
      userRepository.findOne?.mockResolvedValue(makeUser({ id: 'buyer-1' }));
      productRepository.find?.mockResolvedValue([]);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow(
        new BadRequestException('Some products not found'),
      );
    });

    it('fails when requested quantity exceeds stock', async () => {
      userRepository.findOne?.mockResolvedValue(makeUser({ id: 'buyer-1' }));
      productRepository.find?.mockResolvedValue([
        makeProduct({ id: 'product-1', quantity: 1 }),
      ]);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    // The catalogue only lists ACTIVE products, but a cart or a direct link
    // can still reference one the seller has since marked sold or hidden.
    it('refuses products that are no longer active listings', async () => {
      userRepository.findOne?.mockResolvedValue(makeUser({ id: 'buyer-1' }));
      productRepository.find?.mockResolvedValue([
        makeProduct({
          id: 'product-1',
          title: 'Old camera',
          status: ProductStatus.SOLD,
        }),
      ]);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow(
        new BadRequestException('Products not available: Old camera'),
      );

      // Rejected before any stock is touched
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    // Checkout reserves stock before payment, so unpaid orders lock other
    // buyers out of that inventory for 30 minutes each. Without a cap a
    // single account can hold a seller's whole catalogue indefinitely.
    it('refuses checkout once the buyer holds the maximum unpaid orders', async () => {
      userRepository.findOne?.mockResolvedValue(makeUser({ id: 'buyer-1' }));
      queryRunner.manager.count.mockResolvedValue(3);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow(
        new BadRequestException(
          'You already have 3 unpaid orders. Pay for or cancel one before starting another.',
        ),
      );

      // Rejected before any stock is touched
      expect(productRepository.find).not.toHaveBeenCalled();
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });

    it('excludes already-expired orders from the held-order count', async () => {
      userRepository.findOne?.mockResolvedValue(makeUser({ id: 'buyer-1' }));
      productRepository.find?.mockResolvedValue([]);

      await expect(service.createTransaction('buyer-1', dto)).rejects.toThrow();

      // Only orders still inside their payment window count against the cap,
      // otherwise the 10-minute sweep cron would block legitimate retries
      expect(queryRunner.manager.count).toHaveBeenCalledWith(Transaction, {
        where: {
          buyerId: 'buyer-1',
          paymentStatus: PaymentStatus.PENDING,
          expiresAt: MoreThan(expect.any(Date) as unknown as Date),
        },
      });
    });
  });

  describe('findOne authorization', () => {
    it('blocks access for unrelated non-admin user', async () => {
      const buyer = makeUser({ id: 'buyer-1' });
      const tx = makeTransaction({
        buyerId: buyer.id,
        buyer,
        items: [makeTransactionItem({ sellerId: 'seller-1' })],
      });
      transactionRepository.findOne?.mockResolvedValue(tx);

      await expect(
        service.findOne(tx.id, 'other-user', UserRole.USER),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows admin access with the full buyer record', async () => {
      const tx = makeTransaction();
      transactionRepository.findOne?.mockResolvedValue(tx);

      const result = await service.findOne(tx.id, 'admin-id', UserRole.ADMIN);

      expect(result.id).toBe(tx.id);
      expect(result.buyer).toEqual(tx.buyer);
      expect(
        (result as unknown as Record<string, unknown>).fulfillment,
      ).toBeDefined();
    });

    it('trims the buyer to a display identity for seller viewers', async () => {
      const tx = makeTransaction({
        items: [makeTransactionItem({ sellerId: 'seller-1' })],
      });
      transactionRepository.findOne?.mockResolvedValue(tx);

      const result = await service.findOne(tx.id, 'seller-1', UserRole.USER);

      expect(result.buyer).toEqual({
        id: tx.buyer.id,
        name: tx.buyer.name,
        avatarUrl: tx.buyer.avatarUrl,
      });
      // The seller keeps their own full record on their item
      expect(result.items[0].seller).toEqual(tx.items[0].seller);
    });
  });

  describe('updateTransaction', () => {
    it('rejects direct update to PAID payment status', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeTransaction({ paymentStatus: PaymentStatus.PENDING }),
        );

      await expect(
        service.updateTransaction('txn-1', {
          paymentStatus: PaymentStatus.PAID,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Only REFUNDED can be set directly; other payment statuses are managed by their own flows',
        ),
      );
    });

    it('issues a Stripe refund when refunding a paid transaction', async () => {
      const paidTx = makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        paymentIntentId: 'pi_done_123',
        paymentStatus: PaymentStatus.PAID,
      });
      const refundedTx = makeTransaction({
        ...paidTx,
        paymentStatus: PaymentStatus.REFUNDED,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValueOnce(refundedTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_admin_1',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      const result = await service.updateTransaction('txn-1', {
        paymentStatus: PaymentStatus.REFUNDED,
        cancellationReason: 'admin refund',
      });

      expect(stripeService.createRefund).toHaveBeenCalledWith({
        paymentId: 'pi_done_123',
        amount: 10000,
        reason: 'requested_by_customer',
      });
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
        {
          paymentStatus: PaymentStatus.REFUNDED,
          cancellationReason: 'admin refund',
        },
      );
      expect(result.paymentStatus).toBe(PaymentStatus.REFUNDED);
    });

    // A refund that only flips paymentStatus leaves items PAID: the seller
    // can still ship them, they still count toward seller revenue, and the
    // stock is never returned to the listing.
    it('cancels unshipped items and restores their stock when refunding', async () => {
      const unshipped = makeTransactionItem({
        id: 'item-1',
        productId: 'product-1',
        quantity: 2,
        status: ItemStatus.PAID,
      });
      const alreadyShipped = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
        quantity: 1,
        status: ItemStatus.SHIPPED,
      });
      const paidTx = makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        paymentIntentId: 'pi_done_123',
        paymentStatus: PaymentStatus.PAID,
        items: [unshipped, alreadyShipped],
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValueOnce(
          makeTransaction({ ...paidTx, paymentStatus: PaymentStatus.REFUNDED }),
        );
      stripeService.createRefund.mockResolvedValue({
        id: 're_admin_1',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));

      await service.updateTransaction('txn-1', {
        paymentStatus: PaymentStatus.REFUNDED,
      });

      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        2,
        TransactionItem,
        {
          transactionId: 'txn-1',
          status: In([ItemStatus.PENDING, ItemStatus.PAID]),
        },
        { status: ItemStatus.CANCELLED },
      );
      // Only the unshipped item returns to stock; shipped goods are gone
      expect(queryRunner.manager.increment).toHaveBeenCalledTimes(1);
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
    });

    it('rejects REFUNDED when the transaction is not paid', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeTransaction({ paymentStatus: PaymentStatus.PENDING }),
        );

      await expect(
        service.updateTransaction('txn-1', {
          paymentStatus: PaymentStatus.REFUNDED,
        }),
      ).rejects.toThrow(
        new BadRequestException('Only paid transactions can be refunded'),
      );
      expect(stripeService.createRefund).not.toHaveBeenCalled();
    });
  });

  describe('createPaymentIntent', () => {
    const paymentIntentDto: CreatePaymentIntentDto = { transactionId: 'txn-1' };

    it('allows only buyer to create payment intent', async () => {
      const tx = makeTransaction({
        buyerId: 'buyer-1',
        paymentIntentId: undefined as unknown as string,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);

      await expect(
        service.createPaymentIntent(paymentIntentDto, 'another-user'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('creates Stripe customer and payment intent for buyer without customer id', async () => {
      const buyer = makeUser({ id: 'buyer-1', stripeCustomerId: '' });
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: buyer.id,
        buyer,
        totalAmount: 199.5,
        items: [makeTransactionItem()],
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);

      stripeService.createCustomer.mockResolvedValue({ id: 'cus_123' });
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_123',
        client_secret: 'secret_123',
      });
      userRepository.update?.mockResolvedValue(toUpdateResult(1));
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      const result = await service.createPaymentIntent(
        paymentIntentDto,
        buyer.id,
      );

      expect(stripeService.createCustomer).toHaveBeenCalledWith({
        email: buyer.email,
        name: buyer.name,
        phone: buyer.phone,
        metadata: { userId: buyer.id },
      });
      expect(stripeService.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: 19950,
          customerId: 'cus_123',
          metadata: { transactionId: tx.id, buyerId: buyer.id },
        }),
      );
      expect(userRepository.update).toHaveBeenCalledWith(buyer.id, {
        stripeCustomerId: 'cus_123',
      });
      expect(result).toEqual({
        clientSecret: 'secret_123',
        transactionId: tx.id,
      });
    });

    it('reuses existing Stripe customer id', async () => {
      const buyer = makeUser({
        id: 'buyer-1',
        stripeCustomerId: 'cus_existing',
      });
      const tx = makeTransaction({
        buyerId: buyer.id,
        buyer,
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);

      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_123',
        client_secret: 'secret_123',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await service.createPaymentIntent(paymentIntentDto, buyer.id);

      expect(stripeService.createCustomer).not.toHaveBeenCalled();
      expect(stripeService.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: 'cus_existing',
        }),
      );
    });

    it('replaces a saved customer that no longer exists in Stripe and retries', async () => {
      const buyer = makeUser({ id: 'buyer-1', stripeCustomerId: 'cus_stale' });
      const tx = makeTransaction({
        buyerId: buyer.id,
        buyer,
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);

      // What Stripe returns once STRIPE_SECRET_KEY belongs to another account
      stripeService.createPaymentIntent
        .mockRejectedValueOnce(
          new Stripe.errors.StripeInvalidRequestError({
            type: 'invalid_request_error',
            code: 'resource_missing',
            param: 'customer',
            message: "No such customer: 'cus_stale'",
          }),
        )
        .mockResolvedValueOnce({ id: 'pi_123', client_secret: 'secret_123' });
      stripeService.createCustomer.mockResolvedValue({ id: 'cus_new' });
      userRepository.update?.mockResolvedValue(toUpdateResult(1));
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      const result = await service.createPaymentIntent(
        paymentIntentDto,
        buyer.id,
      );

      expect(stripeService.createPaymentIntent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ customerId: 'cus_stale' }),
      );
      expect(stripeService.createPaymentIntent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ customerId: 'cus_new' }),
      );
      expect(userRepository.update).toHaveBeenCalledWith(buyer.id, {
        stripeCustomerId: 'cus_new',
      });
      expect(transactionRepository.update).toHaveBeenCalledWith(
        { id: tx.id, paymentStatus: PaymentStatus.PENDING },
        { paymentIntentId: 'pi_123' },
      );
      expect(result).toEqual({
        clientSecret: 'secret_123',
        transactionId: tx.id,
      });
    });

    // The order was read as pending, but an earlier intent's payment was
    // confirmed while Stripe created this one
    it('never replaces the intent of an order paid in the meantime', async () => {
      const buyer = makeUser({
        id: 'buyer-1',
        stripeCustomerId: 'cus_existing',
      });
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: buyer.id,
        buyer,
        paymentIntentId: 'pi_paid',
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_late',
        client_secret: 'secret_late',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(0));
      stripeService.cancelPaymentIntent.mockResolvedValue({});

      await expect(
        service.createPaymentIntent(paymentIntentDto, buyer.id),
      ).rejects.toThrow(
        new BadRequestException('Transaction is no longer pending'),
      );
      expect(transactionRepository.update).toHaveBeenCalledWith(
        { id: tx.id, paymentStatus: PaymentStatus.PENDING },
        { paymentIntentId: 'pi_late' },
      );
      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith('pi_late');
    });

    it('still reports the paid order when the unused intent cannot be cancelled', async () => {
      const buyer = makeUser({
        id: 'buyer-1',
        stripeCustomerId: 'cus_existing',
      });
      const tx = makeTransaction({
        buyerId: buyer.id,
        buyer,
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_late',
        client_secret: 'secret_late',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(0));
      stripeService.cancelPaymentIntent.mockRejectedValue(
        new Error('stripe down'),
      );

      await expect(
        service.createPaymentIntent(paymentIntentDto, buyer.id),
      ).rejects.toThrow(
        new BadRequestException('Transaction is no longer pending'),
      );
    });

    it('keeps the saved customer when Stripe fails for another reason', async () => {
      const buyer = makeUser({
        id: 'buyer-1',
        stripeCustomerId: 'cus_existing',
      });
      const tx = makeTransaction({
        buyerId: buyer.id,
        buyer,
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(tx);

      stripeService.createPaymentIntent.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'amount_too_small',
          param: 'amount',
          message: 'Amount must be at least ฿10.00 thb',
        }),
      );

      await expect(
        service.createPaymentIntent(paymentIntentDto, buyer.id),
      ).rejects.toThrow(
        new BadRequestException(
          'Payment intent creation failed: Amount must be at least ฿10.00 thb',
        ),
      );
      expect(stripeService.createPaymentIntent).toHaveBeenCalledTimes(1);
      expect(stripeService.createCustomer).not.toHaveBeenCalled();
      expect(userRepository.update).not.toHaveBeenCalled();
    });
  });

  describe('confirmPayment', () => {
    it('allows only buyer in direct confirmation path', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(tx);

      await expect(
        service.confirmPayment(tx.id, 'pi_123', 'other-user'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('confirms payment with atomic pending->paid transition', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PENDING,
      });
      const paidTx = makeTransaction({
        ...tx,
        paymentStatus: PaymentStatus.PAID,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(tx)
        .mockResolvedValueOnce(paidTx);
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_123',
        status: 'succeeded',
        amount: 24000,
        latest_charge: 'ch_123',
      });
      queryRunner.manager.update
        .mockResolvedValueOnce(toUpdateResult(1))
        .mockResolvedValueOnce(toUpdateResult(1));

      const result = await service.confirmPayment(tx.id, 'pi_123', tx.buyerId);

      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        {
          id: tx.id,
          paymentStatus: PaymentStatus.PENDING,
          paymentIntentId: 'pi_123',
        },
        expect.objectContaining({
          paymentStatus: PaymentStatus.PAID,
        }),
      );
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        2,
        TransactionItem,
        { transactionId: tx.id, status: ItemStatus.PENDING },
        { status: ItemStatus.PAID },
      );
      expect(result.paymentStatus).toBe(PaymentStatus.PAID);
    });

    it('rejects confirmation when transaction was already transitioned', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(tx);
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_123',
        status: 'succeeded',
        amount: 24000,
        latest_charge: 'ch_123',
      });
      queryRunner.manager.update.mockResolvedValueOnce(toUpdateResult(0));

      await expect(
        service.confirmPayment(tx.id, 'pi_123', tx.buyerId),
      ).rejects.toThrow(
        new BadRequestException(
          'Transaction is no longer pending and cannot be paid',
        ),
      );
    });

    // findOne read pi_123, then a new payment-intent request stored pi_new
    // before this update ran. The guard on the intent id refuses the update,
    // so the order is never PAID under an intent that did not pay; the
    // webhook for pi_123 then sees a superseded intent and refunds it.
    it('does not mark the order paid when a newer intent replaced this one', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(tx);
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_123',
        status: 'succeeded',
        amount: 24000,
        latest_charge: 'ch_123',
      });
      queryRunner.manager.update.mockResolvedValueOnce(toUpdateResult(0));

      await expect(
        service.confirmPayment(tx.id, 'pi_123', tx.buyerId),
      ).rejects.toThrow(BadRequestException);
      expect(queryRunner.manager.update).toHaveBeenCalledTimes(1);
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Transaction,
        expect.objectContaining({ paymentIntentId: 'pi_123' }),
        expect.anything(),
      );
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
      expect(queryRunner.rollbackTransaction).toHaveBeenCalled();
    });
  });

  describe('confirmPaymentFromWebhook', () => {
    it('does not require buyer context and still uses same transition checks', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PENDING,
      });
      const paidTx = makeTransaction({
        ...tx,
        paymentStatus: PaymentStatus.PAID,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(tx)
        .mockResolvedValueOnce(paidTx);
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_123',
        status: 'succeeded',
        amount: 24000,
        latest_charge: 'ch_123',
      });
      queryRunner.manager.update
        .mockResolvedValueOnce(toUpdateResult(1))
        .mockResolvedValueOnce(toUpdateResult(1));

      await service.confirmPaymentFromWebhook(tx.id, 'pi_123');

      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        {
          id: 'txn-1',
          paymentStatus: PaymentStatus.PENDING,
          paymentIntentId: 'pi_123',
        },
        expect.objectContaining({
          paymentStatus: PaymentStatus.PAID,
        }),
      );
    });

    it('is a no-op when the same intent was already applied', async () => {
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.PAID,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);

      await expect(
        service.confirmPaymentFromWebhook(paidTx.id, 'pi_123'),
      ).resolves.toBeUndefined();

      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
      expect(stripeService.createRefund).not.toHaveBeenCalled();
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
    });

    // Race: the buyer pays seconds before expirePendingTransactions runs, so
    // the charge lands on an order that no longer exists. Previously this
    // threw, the controller turned it into a 400, and Stripe retried for days
    // while the buyer stayed charged.
    it('refunds a payment that lands on an expired transaction', async () => {
      const expiredTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.EXPIRED,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(expiredTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_orphan_1',
        amount: 24000,
        status: 'succeeded',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await expect(
        service.confirmPaymentFromWebhook(expiredTx.id, 'pi_123'),
      ).resolves.toBeUndefined();

      expect(stripeService.createRefund).toHaveBeenCalledWith({
        paymentId: 'pi_123',
        reason: 'requested_by_customer',
      });

      const [, patch] = transactionRepository.update?.mock.calls[0] as [
        string,
        { paymentMetadata: string },
      ];
      const metadata = JSON.parse(patch.paymentMetadata) as {
        orphanedPaymentRefund?: { refundId?: string };
      };
      expect(metadata.orphanedPaymentRefund?.refundId).toBe('re_orphan_1');
    });

    it('refunds a payment for a superseded payment intent', async () => {
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_newer',
        paymentStatus: PaymentStatus.PENDING,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_orphan_2',
        amount: 24000,
        status: 'succeeded',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await service.confirmPaymentFromWebhook(pendingTx.id, 'pi_older');

      expect(stripeService.createRefund).toHaveBeenCalledWith({
        paymentId: 'pi_older',
        reason: 'requested_by_customer',
      });
      // The live intent must not be settled by the stale event
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
    });

    // Never throw at a webhook: a retry would either duplicate a refund that
    // already succeeded or loop forever.
    it('records a failed orphan refund instead of throwing', async () => {
      const expiredTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_123',
        paymentStatus: PaymentStatus.EXPIRED,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(expiredTx);
      stripeService.createRefund.mockRejectedValue(
        new Error('charge_already_refunded'),
      );
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await expect(
        service.confirmPaymentFromWebhook(expiredTx.id, 'pi_123'),
      ).resolves.toBeUndefined();

      const [, patch] = transactionRepository.update?.mock.calls[0] as [
        string,
        { paymentMetadata: string },
      ];
      const metadata = JSON.parse(patch.paymentMetadata) as {
        orphanedPaymentRefund?: { needsManualReconciliation?: boolean };
      };
      expect(metadata.orphanedPaymentRefund?.needsManualReconciliation).toBe(
        true,
      );
    });
  });

  describe('cancelTransaction', () => {
    it('cancels pending transaction and restores stock', async () => {
      const item = makeTransactionItem({
        transactionId: 'txn-1',
        productId: 'product-1',
        quantity: 2,
      });
      const pendingTx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentStatus: PaymentStatus.PENDING,
        items: [item],
      });
      const cancelledTx = makeTransaction({
        ...pendingTx,
        paymentStatus: PaymentStatus.CANCELLED,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(pendingTx)
        .mockResolvedValueOnce(cancelledTx);
      queryRunner.manager.update
        .mockResolvedValueOnce(toUpdateResult(1))
        .mockResolvedValueOnce(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));

      const result = await service.cancelTransaction(
        pendingTx.id,
        pendingTx.buyerId,
        'changed mind',
      );

      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        { id: pendingTx.id, paymentStatus: PaymentStatus.PENDING },
        {
          paymentStatus: PaymentStatus.CANCELLED,
          cancellationReason: 'changed mind',
        },
      );
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
      expect(result.paymentStatus).toBe(PaymentStatus.CANCELLED);
    });

    it('marks refunded, then refunds and records refund metadata', async () => {
      const item = makeTransactionItem({
        transactionId: 'txn-1',
        productId: 'product-1',
        quantity: 1,
      });
      const paidTx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        totalAmount: 100,
        paymentIntentId: 'pi_paid_123',
        paymentStatus: PaymentStatus.PAID,
        items: [item],
      });
      const refundedTx = makeTransaction({
        ...paidTx,
        paymentStatus: PaymentStatus.REFUNDED,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValueOnce(refundedTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_123',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));

      await service.cancelTransaction(
        paidTx.id,
        paidTx.buyerId,
        'buyer request',
      );

      expect(stripeService.createRefund).toHaveBeenCalledWith({
        paymentId: 'pi_paid_123',
        amount: 10000,
        reason: 'requested_by_customer',
      });

      const updateCalls = queryRunner.manager.update.mock.calls as Array<
        [
          unknown,
          unknown,
          { paymentStatus?: PaymentStatus; paymentMetadata?: string },
        ]
      >;
      // First update flips the payment status under the atomic guard...
      expect(updateCalls[0][2].paymentStatus).toBe(PaymentStatus.REFUNDED);
      // ...and the refund metadata is written after the refund succeeds
      const metadataPayload = updateCalls.find(
        (call) => call[2].paymentMetadata,
      )?.[2];
      const metadata = JSON.parse(metadataPayload?.paymentMetadata ?? '{}') as {
        refund?: { id?: string; amount?: number };
      };
      expect(metadata.refund?.id).toBe('re_123');
      expect(metadata.refund?.amount).toBe(10000);
    });

    it('rejects paid cancellation without paymentIntentId', async () => {
      const paidTx = makeTransaction({
        paymentStatus: PaymentStatus.PAID,
        paymentIntentId: undefined as unknown as string,
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);

      await expect(
        service.cancelTransaction(paidTx.id, paidTx.buyerId),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot cancel a paid transaction without payment intent ID',
        ),
      );
    });
  });

  describe('updateTransactionItem', () => {
    const paidParent = () =>
      makeTransaction({ paymentStatus: PaymentStatus.PAID });

    it('allows a seller to ship a paid item directly and auto-sets shippedAt', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
        transaction: paidParent(),
      });
      const shippedItem = makeTransactionItem({
        ...paidItem,
        status: ItemStatus.SHIPPED,
      });

      transactionItemRepository.findOne
        ?.mockResolvedValueOnce(paidItem)
        .mockResolvedValueOnce(shippedItem);
      transactionItemRepository.update?.mockResolvedValue(toUpdateResult(1));
      // Not all items delivered, so the parent transaction stays as-is
      transactionItemRepository.find?.mockResolvedValue([shippedItem]);

      const result = await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
        trackingNumber: 'TH123',
        shippingMethod: 'Grab Express',
      });

      expect(transactionItemRepository.update).toHaveBeenCalledWith(
        'item-1',
        expect.objectContaining({
          status: ItemStatus.SHIPPED,
          trackingNumber: 'TH123',
          shippingMethod: 'Grab Express',
          shippedAt: expect.any(Date) as unknown as Date,
        }),
      );
      expect(result?.status).toBe(ItemStatus.SHIPPED);
    });

    // A seller who could set shippedAt themselves could backdate it past
    // AUTO_DELIVER_DAYS and have autoDeliverShippedItems mark the order
    // delivered within the hour — closing it without shipping anything.
    it('ignores a client-supplied shippedAt and stamps the current time', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
        transaction: paidParent(),
      });
      transactionItemRepository.findOne
        ?.mockResolvedValueOnce(paidItem)
        .mockResolvedValueOnce(
          makeTransactionItem({ ...paidItem, status: ItemStatus.SHIPPED }),
        );
      transactionItemRepository.update?.mockResolvedValue(toUpdateResult(1));

      const before = Date.now();
      await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
        // Backdated well beyond the auto-delivery cutoff
        shippedAt: '2020-01-01T00:00:00.000Z',
      } as Parameters<typeof service.updateTransactionItem>[2]);

      const [, patch] = transactionItemRepository.update?.mock.calls[0] as [
        string,
        { shippedAt: Date },
      ];
      expect(patch.shippedAt).toBeInstanceOf(Date);
      expect(patch.shippedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    // An admin refund leaves items PAID; without a parent guard the seller
    // could keep shipping (and accruing payout) on a refunded order.
    it('blocks shipping an item whose transaction was refunded', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
        transaction: makeTransaction({
          paymentStatus: PaymentStatus.REFUNDED,
        }),
      });
      transactionItemRepository.findOne?.mockResolvedValue(paidItem);

      await expect(
        service.updateTransactionItem('item-1', 'seller-1', {
          status: ItemStatus.SHIPPED,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot update items on a transaction that is refunded',
        ),
      );
      expect(transactionItemRepository.update).not.toHaveBeenCalled();
    });

    it('blocks sellers from setting DELIVERED (carrier flow owns it)', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
      });
      transactionItemRepository.findOne?.mockResolvedValue(paidItem);

      await expect(
        service.updateTransactionItem('item-1', 'seller-1', {
          status: ItemStatus.DELIVERED,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Sellers can only mark items as shipped; delivery is confirmed automatically',
        ),
      );
      expect(transactionItemRepository.update).not.toHaveBeenCalled();
    });

    it('rejects shipping an item that is not paid', async () => {
      const pendingItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PENDING,
      });
      transactionItemRepository.findOne?.mockResolvedValue(pendingItem);

      await expect(
        service.updateTransactionItem('item-1', 'seller-1', {
          status: ItemStatus.SHIPPED,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Invalid item status transition from pending to shipped',
        ),
      );
    });

    it('blocks sellers from updating items they do not own', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
      });
      transactionItemRepository.findOne?.mockResolvedValue(paidItem);

      await expect(
        service.updateTransactionItem('item-1', 'someone-else', {
          status: ItemStatus.SHIPPED,
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('fulfillment derivation', () => {
    const findAsAdmin = async (items: TransactionItem[]) => {
      const tx = makeTransaction({
        paymentStatus: PaymentStatus.PAID,
        items,
      });
      transactionRepository.findOne?.mockResolvedValue(tx);
      return service.findOne(tx.id, 'admin-id', UserRole.ADMIN);
    };

    it('is UNFULFILLED when no item has shipped', async () => {
      const result = await findAsAdmin([
        makeTransactionItem({ status: ItemStatus.PAID }),
      ]);
      expect(result.fulfillmentStatus).toBe(FulfillmentStatus.UNFULFILLED);
    });

    it('is IN_TRANSIT while any active item is shipped but not all delivered', async () => {
      const result = await findAsAdmin([
        makeTransactionItem({ id: 'item-1', status: ItemStatus.SHIPPED }),
        makeTransactionItem({ id: 'item-2', status: ItemStatus.PAID }),
      ]);
      expect(result.fulfillmentStatus).toBe(FulfillmentStatus.IN_TRANSIT);
      expect(result.fulfillment).toEqual({
        totalItems: 2,
        shipped: 1,
        delivered: 0,
        cancelled: 0,
      });
    });

    it('is DELIVERED when every active item is delivered (cancelled ignored)', async () => {
      const result = await findAsAdmin([
        makeTransactionItem({ id: 'item-1', status: ItemStatus.DELIVERED }),
        makeTransactionItem({ id: 'item-2', status: ItemStatus.CANCELLED }),
      ]);
      expect(result.fulfillmentStatus).toBe(FulfillmentStatus.DELIVERED);
    });

    it('is CANCELLED when every item is cancelled or expired', async () => {
      const result = await findAsAdmin([
        makeTransactionItem({ id: 'item-1', status: ItemStatus.CANCELLED }),
        makeTransactionItem({ id: 'item-2', status: ItemStatus.EXPIRED }),
      ]);
      expect(result.fulfillmentStatus).toBe(FulfillmentStatus.CANCELLED);
    });
  });

  describe('getSellerStats', () => {
    // Item status alone counts money that never arrived: `pending` items sit
    // on orders that were never paid, and a refund leaves already-shipped
    // items at shipped/delivered. Every figure has to be gated on the parent
    // transaction being paid.
    interface StatsQueryBuilder {
      leftJoin: jest.Mock;
      select: jest.Mock;
      where: jest.Mock;
      getRawOne: jest.Mock;
    }

    const runStats = async () => {
      const selected: string[] = [];
      const joins: [string, string][] = [];
      const qb: StatsQueryBuilder = {
        leftJoin: jest.fn(),
        select: jest.fn(),
        where: jest.fn(),
        getRawOne: jest.fn().mockResolvedValue(undefined),
      };
      qb.leftJoin.mockImplementation((relation: string, alias: string) => {
        joins.push([relation, alias]);
        return qb;
      });
      qb.select.mockImplementation((columns: string[]) => {
        selected.push(...columns);
        return qb;
      });
      qb.where.mockReturnValue(qb);
      transactionItemRepository.createQueryBuilder?.mockReturnValue(qb);

      await service.getSellerStats('seller-1');
      return { selected, joins };
    };

    it('joins the parent transaction so payment status is available', async () => {
      const { joins } = await runStats();
      expect(joins).toContainEqual(['item.transaction', 'transaction']);
    });

    it('gates every figure on the transaction actually being paid', async () => {
      const { selected } = await runStats();

      expect(selected).toHaveLength(5);
      for (const column of selected) {
        expect(column).toContain("transaction.paymentStatus = 'paid'");
      }
    });

    it('never counts pending items as sales', async () => {
      const { selected } = await runStats();
      const revenue = selected.find((c) => c.includes('totalRevenue'));
      expect(revenue).toBeDefined();
      expect(revenue).not.toContain("'pending'");
    });
  });

  describe('autoDeliverShippedItems', () => {
    it('marks long-shipped items delivered with a delivery timestamp', async () => {
      transactionItemRepository.update?.mockResolvedValue(toUpdateResult(2));

      await service.autoDeliverShippedItems();

      expect(transactionItemRepository.update).toHaveBeenCalledWith(
        {
          status: ItemStatus.SHIPPED,
          shippedAt: LessThan(expect.any(Date) as unknown as Date),
        },
        {
          status: ItemStatus.DELIVERED,
          deliveredAt: expect.any(Date) as unknown as Date,
        },
      );
    });

    it('never throws so the cron keeps running', async () => {
      transactionItemRepository.update?.mockRejectedValue(new Error('db down'));

      await expect(service.autoDeliverShippedItems()).resolves.not.toThrow();
    });
  });

  describe('expirePendingTransactions', () => {
    it('expires pending transactions and restores stock once transitioned', async () => {
      const expiredPendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        items: [
          makeTransactionItem({
            transactionId: 'txn-1',
            productId: 'product-1',
            quantity: 3,
          }),
        ],
      });
      transactionRepository.find?.mockResolvedValue([expiredPendingTx]);
      queryRunner.manager.update
        .mockResolvedValueOnce(toUpdateResult(1))
        .mockResolvedValueOnce(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));

      await service.expirePendingTransactions();

      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        {
          id: expiredPendingTx.id,
          paymentStatus: PaymentStatus.PENDING,
          expiresAt: LessThan(expect.any(Date)),
        },
        {
          paymentStatus: PaymentStatus.EXPIRED,
          cancellationReason: 'Transaction expired after 30 minutes',
        },
      );
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        3,
      );
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        2,
        TransactionItem,
        { transactionId: expiredPendingTx.id, status: ItemStatus.PENDING },
        { status: ItemStatus.EXPIRED },
      );
    });

    it('skips stock restoration if transition was already taken by another flow', async () => {
      const expiredPendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        items: [makeTransactionItem({ transactionId: 'txn-1' })],
      });
      transactionRepository.find?.mockResolvedValue([expiredPendingTx]);
      queryRunner.manager.update.mockResolvedValueOnce(toUpdateResult(0));

      await service.expirePendingTransactions();

      expect(queryRunner.manager.increment).not.toHaveBeenCalled();
      expect(queryRunner.manager.update).toHaveBeenCalledTimes(1);
      expect(stripeService.cancelPaymentIntent).not.toHaveBeenCalled();
    });

    it('cancels the Stripe payment intent of an expired transaction', async () => {
      const expiredPendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        paymentIntentId: 'pi_expired_123',
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        items: [makeTransactionItem({ transactionId: 'txn-1' })],
      });
      transactionRepository.find?.mockResolvedValue([expiredPendingTx]);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));

      await service.expirePendingTransactions();

      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith(
        'pi_expired_123',
      );
    });

    it('continues expiring even when the Stripe cancellation fails', async () => {
      const expiredPendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        paymentIntentId: 'pi_gone_123',
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        items: [makeTransactionItem({ transactionId: 'txn-1' })],
      });
      transactionRepository.find?.mockResolvedValue([expiredPendingTx]);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      queryRunner.manager.increment.mockResolvedValue(toUpdateResult(1));
      stripeService.cancelPaymentIntent.mockRejectedValue(
        new Error('intent already canceled'),
      );

      await expect(service.expirePendingTransactions()).resolves.not.toThrow();
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
    });
  });

  // The SQL of each move is covered against Postgres; these pin down where
  // every flow runs it relative to its commit, and what the cache sees
  describe('listing sale status', () => {
    const firstCall = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
    const committedAt = () => firstCall(queryRunner.commitTransaction);
    const reopenCall = [
      Product,
      { id: In(['product-1']), status: ProductStatus.SOLD, quantity: 0 },
      { status: ProductStatus.ACTIVE },
    ];

    it('reserves a listing inside the checkout that takes its last unit', async () => {
      const buyer = makeUser({ id: 'buyer-1' });
      const product = makeProduct({ id: 'product-1', quantity: 1 });
      const tx = makeTransaction({ id: 'txn-1', buyer, buyerId: buyer.id });
      const savedItem = makeTransactionItem({ quantity: 1 });
      userRepository.findOne?.mockResolvedValue(buyer);
      productRepository.find?.mockResolvedValue([product]);
      transactionRepository.create?.mockReturnValue(tx);
      transactionItemRepository.create?.mockImplementation(
        (payload: TransactionItem): TransactionItem => payload,
      );
      queryRunner.manager.save
        .mockResolvedValueOnce(tx)
        .mockResolvedValueOnce(savedItem);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      jest.spyOn(service, 'findOne').mockResolvedValue(tx);

      await service.createTransaction(buyer.id, {
        items: [{ productId: 'product-1', quantity: 1 }],
        shippingInfo: { recipientName: 'Buyer', phone: '+66', address: 'BKK' },
      });

      expect(saleStatusQuery.where).toHaveBeenCalledWith('id IN (:...ids)', {
        ids: ['product-1'],
      });
      expect(saleStatusQuery.set).toHaveBeenCalledWith({
        status: ProductStatus.RESERVED,
      });
      expect(firstCall(queryRunner.manager.createQueryBuilder)).toBeLessThan(
        committedAt(),
      );
      expect(productCacheService.invalidateProductCache).toHaveBeenCalledWith(
        'product-1',
        'seller-1',
      );
      expect(
        firstCall(productCacheService.invalidateProductCache),
      ).toBeGreaterThan(committedAt());
    });

    describe('on payment', () => {
      const pendingTx = () =>
        makeTransaction({
          id: 'txn-1',
          paymentIntentId: 'pi_123',
          paymentStatus: PaymentStatus.PENDING,
          items: [makeTransactionItem()],
        });

      beforeEach(() => {
        jest
          .spyOn(service, 'findOne')
          .mockResolvedValueOnce(pendingTx())
          .mockResolvedValueOnce(
            makeTransaction({
              ...pendingTx(),
              paymentStatus: PaymentStatus.PAID,
            }),
          );
        stripeService.retrievePaymentIntent.mockResolvedValue({
          id: 'pi_123',
          status: 'succeeded',
        });
        queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      });

      // Inside the transaction, two orders paying for a listing's last units
      // at once would each still see the other as pending
      it('marks listings sold only after the payment commits', async () => {
        await service.confirmPayment('txn-1', 'pi_123', 'buyer-1');

        expect(queryRunner.manager.createQueryBuilder).not.toHaveBeenCalled();
        expect(firstCall(dataSourceManager.createQueryBuilder)).toBeGreaterThan(
          committedAt(),
        );
        expect(saleStatusQuery.set).toHaveBeenCalledWith({
          status: ProductStatus.SOLD,
        });
        expect(productCacheService.invalidateProductCache).toHaveBeenCalledWith(
          'product-1',
          'seller-1',
        );
      });

      it('still confirms the payment when the status update fails', async () => {
        saleStatusQuery.execute.mockRejectedValue(
          new Error('connection reset'),
        );

        const result = await service.confirmPayment(
          'txn-1',
          'pi_123',
          'buyer-1',
        );

        expect(result.paymentStatus).toBe(PaymentStatus.PAID);
        expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
      });
    });

    it('reopens a sold-out listing before a paid cancellation restores its stock', async () => {
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_paid_123',
        paymentStatus: PaymentStatus.PAID,
        items: [makeTransactionItem({ status: ItemStatus.PAID })],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({ id: 're_1' });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(queryRunner.manager.update).toHaveBeenCalledWith(...reopenCall);
      const reopenedAt = (
        queryRunner.manager.update.mock.calls as unknown[][]
      ).findIndex((call) => call[0] === Product);
      expect(
        queryRunner.manager.update.mock.invocationCallOrder[reopenedAt],
      ).toBeLessThan(firstCall(queryRunner.manager.increment));
      expect(firstCall(queryRunner.manager.createQueryBuilder)).toBeLessThan(
        committedAt(),
      );
    });

    // A pending order only held the listing; a SOLD one was the seller's call
    it('does not reopen listings when an unpaid order is cancelled', async () => {
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        items: [makeTransactionItem()],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(queryRunner.manager.update).not.toHaveBeenCalledWith(
        ...reopenCall,
      );
      // Its RESERVED listing still goes back to ACTIVE via the sync
      expect(firstCall(queryRunner.manager.createQueryBuilder)).toBeLessThan(
        committedAt(),
      );
    });

    it('reopens only the listings of unshipped items on an admin refund', async () => {
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_done_123',
        paymentStatus: PaymentStatus.PAID,
        items: [
          makeTransactionItem({ status: ItemStatus.PAID }),
          makeTransactionItem({
            id: 'item-2',
            productId: 'product-2',
            status: ItemStatus.SHIPPED,
          }),
        ],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({ id: 're_admin_1' });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      await service.updateTransaction('txn-1', {
        paymentStatus: PaymentStatus.REFUNDED,
      });

      expect(queryRunner.manager.update).toHaveBeenCalledWith(...reopenCall);
      expect(saleStatusQuery.where).toHaveBeenCalledWith('id IN (:...ids)', {
        ids: ['product-1'],
      });
      expect(productCacheService.invalidateProductCache).toHaveBeenCalledTimes(
        1,
      );
    });

    it('puts listings of expired orders back on sale before committing', async () => {
      transactionRepository.find?.mockResolvedValue([
        makeTransaction({
          id: 'txn-1',
          paymentStatus: PaymentStatus.PENDING,
          items: [makeTransactionItem()],
        }),
      ]);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      await service.expirePendingTransactions();

      expect(saleStatusQuery.where).toHaveBeenCalledWith('id IN (:...ids)', {
        ids: ['product-1'],
      });
      expect(firstCall(queryRunner.manager.createQueryBuilder)).toBeLessThan(
        committedAt(),
      );
      expect(productCacheService.invalidateProductCache).toHaveBeenCalledWith(
        'product-1',
        'seller-1',
      );
    });

    it('reconciles stuck listings and clears the cache only for those it changed', async () => {
      productRepository.find?.mockResolvedValue([
        { id: 'product-stuck', sellerId: 'seller-1' },
        { id: 'product-held', sellerId: 'seller-2' },
      ]);
      // Moves run in order: to ACTIVE, to RESERVED, to SOLD
      saleStatusQuery.execute
        .mockResolvedValueOnce({ raw: [] })
        .mockResolvedValueOnce({ raw: [] })
        .mockResolvedValueOnce({ raw: [{ id: 'product-stuck' }] });

      await service.reconcileSaleStatuses();

      expect(productRepository.find).toHaveBeenCalledWith({
        select: { id: true, sellerId: true },
        where: [
          { status: ProductStatus.RESERVED },
          { status: ProductStatus.ACTIVE, quantity: 0 },
        ],
      });
      expect(productCacheService.invalidateProductCache).toHaveBeenCalledTimes(
        1,
      );
      expect(productCacheService.invalidateProductCache).toHaveBeenCalledWith(
        'product-stuck',
        'seller-1',
      );
    });

    it('never throws from the reconcile cron', async () => {
      productRepository.find?.mockRejectedValue(new Error('db down'));

      await expect(service.reconcileSaleStatuses()).resolves.toBeUndefined();
    });
  });
});
