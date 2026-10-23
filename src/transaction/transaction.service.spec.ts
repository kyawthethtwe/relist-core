import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import Stripe from 'stripe';
import {
  DataSource,
  In,
  IsNull,
  LessThan,
  MoreThan,
  MoreThanOrEqual,
  Not,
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

// What updateOpenItems' UPDATE … RETURNING hands back for these items
const returnedRows = (...items: TransactionItem[]) => ({
  raw: items.map(({ id, productId, sellerId, quantity }) => ({
    id,
    productId,
    sellerId,
    quantity,
  })),
});

// Stripe turned the request down: nothing was applied
const stripeRejection = () =>
  new Stripe.errors.StripeInvalidRequestError({
    type: 'invalid_request_error',
    code: 'charge_disputed',
    message: 'Charge has been disputed',
  });

// The request may have been applied: Stripe never answered
const stripeTimeout = () =>
  new Stripe.errors.StripeConnectionError({
    type: 'api_error',
    message: 'socket hang up',
  });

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
    refundedAmount: 0,
    paidAt: null,
    shipByDeadline: null,
    // Far enough ahead that checkout code never treats it as expired
    expiresAt: new Date('2099-01-01T00:30:00.000Z'),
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
  refundedAt: null,
  refundAmount: null,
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
      findOne: jest.Mock;
      createQueryBuilder: jest.Mock;
    };
  };
  // syncSaleStatus's UPDATE … RETURNING chain, shared by the transaction's
  // manager and dataSource.manager; `execute` resolves the changed rows
  let saleStatusQuery: Record<
    'update' | 'set' | 'where' | 'andWhere' | 'returning' | 'execute',
    jest.Mock
  >;
  // updateOpenItems' UPDATE … RETURNING on transaction_item, reached through
  // the same createQueryBuilder().update(TransactionItem); `execute`
  // resolves the rows the statement changed
  let itemUpdateQuery: Record<
    'set' | 'where' | 'andWhere' | 'returning' | 'execute',
    jest.Mock
  >;
  let dataSourceManager: { createQueryBuilder: jest.Mock };
  let productCacheService: { invalidateProductCache: jest.Mock };

  beforeEach(async () => {
    itemUpdateQuery = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [] }),
    };
    saleStatusQuery = {
      update: jest.fn(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ raw: [] }),
    };
    saleStatusQuery.update.mockImplementation((target: unknown) =>
      target === TransactionItem ? itemUpdateQuery : saleStatusQuery,
    );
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
        // The row-locked re-read every refund flow starts with
        findOne: jest.fn(),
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

    describe('for a seller who did not buy the order', () => {
      const mixedOrder = (paymentStatus: PaymentStatus) =>
        makeTransaction({
          totalAmount: 340,
          totalCommission: 17,
          refundedAmount: 100,
          paymentStatus,
          paymentIntentId: 'pi_secret',
          paymentMetadata: JSON.stringify({ chargeId: 'ch_1' }),
          items: [
            makeTransactionItem({
              id: 'item-1',
              sellerId: 'seller-1',
              totalPrice: 240,
              commissionAmount: 12,
            }),
            makeTransactionItem({
              id: 'item-2',
              sellerId: 'seller-2',
              productId: 'product-2',
              totalPrice: 100,
              commissionAmount: 5,
              status: ItemStatus.CANCELLED,
              refundedAt: new Date(),
              refundAmount: 100,
            }),
          ],
        });

      it('shows only their items, priced from those items', async () => {
        transactionRepository.findOne?.mockResolvedValue(
          mixedOrder(PaymentStatus.PAID),
        );

        const result = await service.findOne(
          'txn-1',
          'seller-1',
          UserRole.USER,
        );

        expect(result.items.map((item) => item.id)).toEqual(['item-1']);
        expect(result.totalAmount).toBe(240);
        expect(result.totalCommission).toBe(12);
        // The other seller's refund is not theirs either
        expect(result.refundedAmount).toBe(0);
        expect(result.fulfillment?.totalItems).toBe(1);
      });

      it('leaves out the payment details', async () => {
        transactionRepository.findOne?.mockResolvedValue(
          mixedOrder(PaymentStatus.PAID),
        );

        const result = await service.findOne(
          'txn-1',
          'seller-1',
          UserRole.USER,
        );
        const body = JSON.parse(JSON.stringify(result)) as Record<
          string,
          unknown
        >;

        expect(body).not.toHaveProperty('paymentIntentId');
        expect(body).not.toHaveProperty('paymentMetadata');
        expect(body.shippingInstructions).toBeDefined();
      });

      it('hides the shipping address unless the order is paid', async () => {
        transactionRepository.findOne?.mockResolvedValue(
          mixedOrder(PaymentStatus.REFUNDED),
        );

        const result = await service.findOne(
          'txn-1',
          'seller-1',
          UserRole.USER,
        );

        expect(result.shippingInstructions).toBeUndefined();
      });

      it('keeps the full order for the buyer and for admins', async () => {
        transactionRepository.findOne?.mockResolvedValue(
          mixedOrder(PaymentStatus.PAID),
        );

        const asBuyer = await service.findOne(
          'txn-1',
          'buyer-1',
          UserRole.USER,
        );
        const asAdmin = await service.findOne(
          'txn-1',
          'admin-1',
          UserRole.ADMIN,
        );

        for (const result of [asBuyer, asAdmin]) {
          expect(result.items).toHaveLength(2);
          expect(result.totalAmount).toBe(340);
          expect(result.refundedAmount).toBe(100);
          expect(result.paymentIntentId).toBe('pi_secret');
        }
      });

      it('applies the same view to my-sales', async () => {
        const qb = {
          leftJoinAndSelect: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          skip: jest.fn().mockReturnThis(),
          take: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          getManyAndCount: jest
            .fn()
            .mockResolvedValue([[mixedOrder(PaymentStatus.PAID)], 1]),
        };
        transactionRepository.createQueryBuilder?.mockReturnValue(qb);

        const result = await service.findAll(
          { sellerId: 'seller-2' },
          'seller-2',
          UserRole.USER,
        );

        expect(result.data[0].items.map((item) => item.id)).toEqual(['item-2']);
        expect(result.data[0].totalAmount).toBe(100);
        expect(result.data[0].refundedAmount).toBe(100);
        expect(result.data[0].paymentIntentId).toBeUndefined();
      });
    });

    // ColumnNumericTransformer parses a null numeric as NaN
    it('reports a missing refund amount as null', async () => {
      transactionRepository.findOne?.mockResolvedValue(
        makeTransaction({
          items: [makeTransactionItem({ refundAmount: NaN })],
        }),
      );

      const result = await service.findOne('txn-1', 'buyer-1', UserRole.USER);

      expect(result.items[0].refundAmount).toBeNull();
    });
  });

  describe('getSaleItems', () => {
    it("prices each order from the seller's own lines and trims it", async () => {
      const own = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        totalPrice: 240,
        commissionAmount: 12,
      });
      const ownSecond = makeTransactionItem({
        id: 'item-3',
        sellerId: 'seller-1',
        totalPrice: 60,
        commissionAmount: 3,
      });
      const order = makeTransaction({
        totalAmount: 400,
        paymentStatus: PaymentStatus.PENDING,
        paymentIntentId: 'pi_secret',
        paymentMetadata: '{}',
        // The join brings only the seller's lines
        items: [own, ownSecond],
      });
      const qb = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getManyAndCount: jest
          .fn()
          .mockResolvedValue([[{ ...own, transaction: order }], 1]),
      };
      transactionItemRepository.createQueryBuilder?.mockReturnValue(qb);

      const result = await service.getSaleItems('seller-1', {});
      const nested = result.data[0].transaction;

      expect(qb.leftJoinAndSelect).toHaveBeenCalledWith(
        'transaction.items',
        'sellerItems',
        'sellerItems.sellerId = :sellerId',
        { sellerId: 'seller-1' },
      );
      expect(nested.totalAmount).toBe(300);
      expect(nested.totalCommission).toBe(15);
      expect(nested.items).toBeUndefined();
      expect(nested.paymentIntentId).toBeUndefined();
      expect(nested.paymentMetadata).toBeUndefined();
      // Not paid yet: nothing to ship, so no address
      expect(nested.shippingInstructions).toBeUndefined();
      expect(nested.buyer).toEqual({
        id: 'buyer-1',
        name: 'Buyer',
        avatarUrl: 'https://example.com/avatar.jpg',
      });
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

    const calledAt = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];

    const paidOrder = (overrides: Partial<Transaction> = {}) =>
      makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        paymentIntentId: 'pi_done_123',
        paymentStatus: PaymentStatus.PAID,
        ...overrides,
      });

    const refundAsAdmin = (reason?: string) =>
      service.updateTransaction(
        'txn-1',
        { paymentStatus: PaymentStatus.REFUNDED, cancellationReason: reason },
        'admin-1',
        UserRole.ADMIN,
      );

    it('issues a Stripe refund when refunding a paid transaction', async () => {
      const paidTx = paidOrder();
      const refundedTx = makeTransaction({
        ...paidTx,
        paymentStatus: PaymentStatus.REFUNDED,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValueOnce(refundedTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_admin_1',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      const result = await refundAsAdmin('admin refund');

      expect(stripeService.createRefund).toHaveBeenCalledWith({
        paymentId: 'pi_done_123',
        amount: 10000,
        reason: 'requested_by_customer',
        metadata: {
          transactionId: 'txn-1',
          scope: 'order',
          note: 'admin refund',
        },
        idempotencyKey: expect.stringMatching(
          /^refund-txn-1-order-\d+$/,
        ) as unknown as string,
      });
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
        {
          paymentStatus: PaymentStatus.REFUNDED,
          refundedAmount: 100,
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
      const paidTx = paidOrder({ items: [unshipped, alreadyShipped] });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValueOnce(
          makeTransaction({ ...paidTx, paymentStatus: PaymentStatus.REFUNDED }),
        );
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({ id: 're_admin_1' });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute
        .mockResolvedValueOnce(returnedRows(unshipped))
        .mockResolvedValueOnce(returnedRows(alreadyShipped));

      await refundAsAdmin();

      // Unshipped lines are cancelled and stamped refunded...
      expect(itemUpdateQuery.set).toHaveBeenNthCalledWith(1, {
        status: ItemStatus.CANCELLED,
        refundedAt: expect.any(Date) as unknown as Date,
        refundAmount: expect.any(Function) as unknown as () => string,
      });
      expect(itemUpdateQuery.where).toHaveBeenNthCalledWith(
        1,
        'status IN (:...statuses)',
        { statuses: [ItemStatus.PENDING, ItemStatus.PAID] },
      );
      // ...shipped ones keep their status and are only stamped
      expect(itemUpdateQuery.set).toHaveBeenNthCalledWith(2, {
        refundedAt: expect.any(Date) as unknown as Date,
        refundAmount: expect.any(Function) as unknown as () => string,
      });
      expect(itemUpdateQuery.where).toHaveBeenNthCalledWith(
        2,
        'status IN (:...statuses)',
        { statuses: [ItemStatus.SHIPPED, ItemStatus.DELIVERED] },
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

    // The refund used to run inside the open DB transaction: if the commit
    // failed after Stripe had refunded, the order stayed PAID. Now the
    // state change commits first, and the stock only comes back once the
    // money did.
    it('commits the refunded state before calling Stripe, and restocks after', async () => {
      const unshipped = makeTransactionItem({ status: ItemStatus.PAID });
      const paidTx = paidOrder({ items: [unshipped] });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(unshipped));
      stripeService.createRefund.mockResolvedValue({ id: 're_1' });

      await refundAsAdmin();

      expect(calledAt(queryRunner.commitTransaction)).toBeLessThan(
        calledAt(stripeService.createRefund),
      );
      expect(calledAt(queryRunner.manager.increment)).toBeGreaterThan(
        calledAt(stripeService.createRefund),
      );
      // Paying back, recording the refund and restocking: three commits
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(3);
      expect(queryRunner.rollbackTransaction).not.toHaveBeenCalled();
    });

    it('records the Stripe refund on the order after it went through', async () => {
      const paidTx = paidOrder({
        paymentMetadata: JSON.stringify({ id: 'pi_done_123', paidAt: 'x' }),
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      stripeService.createRefund.mockResolvedValue({
        id: 're_1',
        amount: 10000,
        status: 'succeeded',
      });

      await refundAsAdmin();

      const metadataCall = (
        queryRunner.manager.update.mock.calls as [
          unknown,
          unknown,
          { paymentMetadata?: string },
        ][]
      ).find((call) => call[2].paymentMetadata);
      const metadata = JSON.parse(
        metadataCall?.[2].paymentMetadata ?? '{}',
      ) as {
        id?: string;
        refunds?: Record<string, { id?: string; idempotencyKey?: string }>;
      };
      // Existing keys survive; the refund lands under its scope
      expect(metadata.id).toBe('pi_done_123');
      expect(metadata.refunds?.order?.id).toBe('re_1');
      expect(metadata.refunds?.order?.idempotencyKey).toMatch(
        /^refund-txn-1-order-/,
      );
    });

    it('refunds only what the order still holds', async () => {
      // An item refund already returned 40 of the 100
      const paidTx = paidOrder({ refundedAmount: 40 });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      stripeService.createRefund.mockResolvedValue({ id: 're_1' });

      await refundAsAdmin();

      expect(stripeService.createRefund).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 6000 }),
      );
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        1,
        Transaction,
        { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
        expect.objectContaining({ refundedAmount: 100 }),
      );
    });

    it('closes the order without calling Stripe when nothing is left to refund', async () => {
      const paidTx = paidOrder({ refundedAmount: 100 });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      await refundAsAdmin();

      expect(stripeService.createRefund).not.toHaveBeenCalled();
    });

    // The admin refund restocked every item it had read as unshipped. One
    // that shipped (or was cancelled) in the meantime is not in the
    // RETURNING rows, so its stock is left alone.
    it('restocks only the rows the cancel actually changed', async () => {
      const first = makeTransactionItem({
        id: 'item-1',
        productId: 'product-1',
        status: ItemStatus.PAID,
      });
      const shippedMeanwhile = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
        status: ItemStatus.PAID,
      });
      const paidTx = paidOrder({ items: [first, shippedMeanwhile] });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(first));
      stripeService.createRefund.mockResolvedValue({ id: 're_1' });

      await refundAsAdmin();

      expect(queryRunner.manager.increment).toHaveBeenCalledTimes(1);
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
    });

    it('refuses when another flow closed the order since it was read', async () => {
      const paidTx = paidOrder();
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(
        makeTransaction({ ...paidTx, paymentStatus: PaymentStatus.REFUNDED }),
      );

      await expect(refundAsAdmin()).rejects.toThrow(
        new BadRequestException(
          'Transaction is no longer refundable in its current state',
        ),
      );
      expect(queryRunner.manager.update).not.toHaveBeenCalled();
      expect(stripeService.createRefund).not.toHaveBeenCalled();
    });

    describe('when Stripe refuses the refund', () => {
      const unshipped = makeTransactionItem({
        id: 'item-1',
        status: ItemStatus.PAID,
      });
      const shipped = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
        status: ItemStatus.SHIPPED,
      });

      beforeEach(() => {
        const paidTx = paidOrder({ items: [unshipped, shipped] });
        jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
        // First the order as checkout left it, then as the refund left it
        queryRunner.manager.findOne
          .mockResolvedValueOnce(paidTx)
          .mockResolvedValue(
            makeTransaction({
              ...paidTx,
              paymentStatus: PaymentStatus.REFUNDED,
              refundedAmount: 100,
            }),
          );
        queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
        itemUpdateQuery.execute
          .mockResolvedValueOnce(returnedRows(unshipped))
          .mockResolvedValueOnce(returnedRows(shipped));
        stripeService.createRefund.mockRejectedValue(stripeRejection());
      });

      it('restores the order exactly as it was and reports the failure', async () => {
        await expect(refundAsAdmin('admin refund')).rejects.toThrow(
          new BadRequestException('Refund failed: Charge has been disputed'),
        );

        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          Transaction,
          'txn-1',
          {
            refundedAmount: 0,
            paymentStatus: PaymentStatus.PAID,
            cancellationReason: expect.any(Function) as unknown as () => string,
          },
        );
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          TransactionItem,
          { id: In(['item-1']), status: ItemStatus.CANCELLED },
          { status: ItemStatus.PAID, refundedAt: null, refundAmount: null },
        );
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          TransactionItem,
          { id: In(['item-2']) },
          { refundedAt: null, refundAmount: null },
        );
      });

      it('never restocks, since no money went back', async () => {
        await expect(refundAsAdmin()).rejects.toThrow(BadRequestException);
        expect(queryRunner.manager.increment).not.toHaveBeenCalled();
      });
    });

    // A dropped connection or a 5xx may hide a refund Stripe did apply.
    // Reverting would leave the order PAID for money that went back.
    it('keeps the order refunded and flags it when the outcome is unknown', async () => {
      const unshipped = makeTransactionItem({ status: ItemStatus.PAID });
      const paidTx = paidOrder({ items: [unshipped] });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(unshipped));
      stripeService.createRefund.mockRejectedValue(stripeTimeout());

      const failure = (await refundAsAdmin().catch(
        (error: unknown) => error,
      )) as HttpException;

      expect(failure).toBeInstanceOf(HttpException);
      expect(failure.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
      expect(queryRunner.manager.update).not.toHaveBeenCalledWith(
        Transaction,
        'txn-1',
        expect.objectContaining({ paymentStatus: PaymentStatus.PAID }),
      );
      expect(queryRunner.manager.increment).not.toHaveBeenCalled();

      const metadataCall = (
        queryRunner.manager.update.mock.calls as [
          unknown,
          unknown,
          { paymentMetadata?: string },
        ][]
      ).find((call) => call[2].paymentMetadata);
      const metadata = JSON.parse(
        metadataCall?.[2].paymentMetadata ?? '{}',
      ) as {
        refunds?: Record<
          string,
          { status?: string; needsManualReconciliation?: boolean }
        >;
      };
      expect(metadata.refunds?.order).toEqual(
        expect.objectContaining({
          status: 'unknown',
          needsManualReconciliation: true,
        }),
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

    const pendingWithIntent = (overrides: Partial<Transaction> = {}) =>
      makeTransaction({
        id: 'txn-1',
        buyer: makeUser({ id: 'buyer-1', stripeCustomerId: 'cus_existing' }),
        totalAmount: 240,
        paymentIntentId: 'pi_live',
        paymentStatus: PaymentStatus.PENDING,
        ...overrides,
      });

    it('refuses an order already past expiresAt', async () => {
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(
        pendingWithIntent({
          expiresAt: new Date(Date.now() - 60_000),
        }),
      );

      await expect(
        service.createPaymentIntent(paymentIntentDto, 'buyer-1'),
      ).rejects.toThrow(new BadRequestException('Transaction has expired'));
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
    });

    // A new intent per click left several live ones for one order; paying
    // an older one got it refunded as superseded
    it('hands out the current intent again while it can still be paid', async () => {
      jest
        .spyOn(service, 'findOneEntity')
        .mockResolvedValue(pendingWithIntent());
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_live',
        status: 'requires_payment_method',
        amount: 24000,
        client_secret: 'secret_live',
      });

      const result = await service.createPaymentIntent(
        paymentIntentDto,
        'buyer-1',
      );

      expect(result).toEqual({
        clientSecret: 'secret_live',
        transactionId: 'txn-1',
      });
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
      expect(transactionRepository.update).not.toHaveBeenCalled();
    });

    it('refuses to replace an intent whose payment is already moving', async () => {
      jest
        .spyOn(service, 'findOneEntity')
        .mockResolvedValue(pendingWithIntent());
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_live',
        status: 'processing',
        amount: 24000,
      });

      await expect(
        service.createPaymentIntent(paymentIntentDto, 'buyer-1'),
      ).rejects.toThrow(
        new BadRequestException(
          'A payment for this order is already being processed',
        ),
      );
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
    });

    it('replaces a dead intent under a key that names the one it replaces', async () => {
      jest
        .spyOn(service, 'findOneEntity')
        .mockResolvedValue(pendingWithIntent());
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_live',
        status: 'canceled',
        amount: 24000,
      });
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_next',
        client_secret: 'secret_next',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await service.createPaymentIntent(paymentIntentDto, 'buyer-1');

      expect(stripeService.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: 'pi-txn-1-pi_live-cus_existing',
        }),
      );
      // Already dead: nothing to cancel
      expect(stripeService.cancelPaymentIntent).not.toHaveBeenCalled();
    });

    it('cancels a live intent it replaced for a different amount', async () => {
      jest
        .spyOn(service, 'findOneEntity')
        .mockResolvedValue(pendingWithIntent());
      stripeService.retrievePaymentIntent.mockResolvedValue({
        id: 'pi_live',
        status: 'requires_payment_method',
        amount: 99,
      });
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_next',
        client_secret: 'secret_next',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      const result = await service.createPaymentIntent(
        paymentIntentDto,
        'buyer-1',
      );

      expect(result.clientSecret).toBe('secret_next');
      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith('pi_live');
    });

    it('mints a new intent when Stripe no longer has the stored one', async () => {
      jest
        .spyOn(service, 'findOneEntity')
        .mockResolvedValue(pendingWithIntent());
      stripeService.retrievePaymentIntent.mockRejectedValue(
        new Stripe.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'resource_missing',
          message: "No such payment_intent: 'pi_live'",
        }),
      );
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_next',
        client_secret: 'secret_next',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      const result = await service.createPaymentIntent(
        paymentIntentDto,
        'buyer-1',
      );

      expect(result.clientSecret).toBe('secret_next');
    });

    it('sends an idempotency key for a first intent', async () => {
      const firstAttempt = pendingWithIntent({
        paymentIntentId: undefined as unknown as string,
      });
      jest.spyOn(service, 'findOneEntity').mockResolvedValue(firstAttempt);
      stripeService.createPaymentIntent.mockResolvedValue({
        id: 'pi_first',
        client_secret: 'secret_first',
      });
      transactionRepository.update?.mockResolvedValue(toUpdateResult(1));

      await service.createPaymentIntent(paymentIntentDto, 'buyer-1');

      expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
      expect(stripeService.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: 'pi-txn-1-none-cus_existing',
        }),
      );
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
          paidAt: expect.any(Date) as unknown as Date,
          // Stamped at payment; orders without one are never auto-cancelled
          shipByDeadline: expect.any(Date) as unknown as Date,
        }),
      );
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        2,
        TransactionItem,
        { transactionId: tx.id, status: ItemStatus.PENDING },
        { status: ItemStatus.PAID },
      );
      expect(result.paymentStatus).toBe(PaymentStatus.PAID);
      // SHIP_BY_DAYS is unset in this config, so the default 7 days apply
      const [, , paidValues] = queryRunner.manager.update.mock.calls[0] as [
        unknown,
        unknown,
        { paidAt: Date; shipByDeadline: Date },
      ];
      expect(
        paidValues.shipByDeadline.getTime() - paidValues.paidAt.getTime(),
      ).toBe(7 * 24 * 60 * 60 * 1000);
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
        metadata: { transactionId: 'txn-1', scope: 'orphaned-payment' },
        // A redelivered event gets the same refund back, not a second one
        idempotencyKey: 'orphan-refund-pi_123',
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

      expect(stripeService.createRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: 'pi_older',
          idempotencyKey: 'orphan-refund-pi_older',
        }),
      );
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
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));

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
      // Guarded: only lines still pending/paid are cancelled
      expect(itemUpdateQuery.set).toHaveBeenCalledWith({
        status: ItemStatus.CANCELLED,
      });
      expect(itemUpdateQuery.where).toHaveBeenCalledWith(
        'status IN (:...statuses)',
        { statuses: [ItemStatus.PENDING, ItemStatus.PAID] },
      );
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
      expect(stripeService.createRefund).not.toHaveBeenCalled();
      expect(result.paymentStatus).toBe(PaymentStatus.CANCELLED);
    });

    // Items were cancelled by transactionId with no status guard, so a line
    // the seller shipped after the buyer's read was silently cancelled too
    it('rolls back when a line changed since the buyer saw the order', async () => {
      const first = makeTransactionItem({ id: 'item-1' });
      const second = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
      });
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        items: [first, second],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(first));

      await expect(
        service.cancelTransaction('txn-1', 'buyer-1'),
      ).rejects.toThrow(
        new BadRequestException(
          'Transaction is no longer cancellable in its current state',
        ),
      );
      expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
      expect(queryRunner.manager.increment).not.toHaveBeenCalled();
    });

    it('cancels the payment intent of an unpaid order after committing', async () => {
      const item = makeTransactionItem();
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_open',
        paymentStatus: PaymentStatus.PENDING,
        items: [item],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));
      stripeService.cancelPaymentIntent.mockResolvedValue({});

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith('pi_open');
      expect(
        stripeService.cancelPaymentIntent.mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        queryRunner.commitTransaction.mock.invocationCallOrder[0],
      );
    });

    it('still cancels the order when its intent cannot be cancelled', async () => {
      const item = makeTransactionItem();
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_open',
        paymentStatus: PaymentStatus.PENDING,
        items: [item],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));
      stripeService.cancelPaymentIntent.mockRejectedValue(
        new Error('intent already succeeded'),
      );

      await expect(
        service.cancelTransaction('txn-1', 'buyer-1'),
      ).resolves.toBeDefined();
    });

    it('marks refunded, then refunds and records refund metadata', async () => {
      const item = makeTransactionItem({
        transactionId: 'txn-1',
        productId: 'product-1',
        quantity: 1,
        status: ItemStatus.PAID,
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
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_123',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));

      await service.cancelTransaction(
        paidTx.id,
        paidTx.buyerId,
        'buyer request',
      );

      expect(stripeService.createRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: 'pi_paid_123',
          amount: 10000,
          reason: 'requested_by_customer',
        }),
      );

      const updateCalls = queryRunner.manager.update.mock.calls as Array<
        [
          unknown,
          unknown,
          { paymentStatus?: PaymentStatus; paymentMetadata?: string },
        ]
      >;
      // First update flips the payment status under the atomic guard...
      expect(updateCalls[0][2].paymentStatus).toBe(PaymentStatus.REFUNDED);
      // ...and is committed before Stripe is asked for the money
      expect(
        queryRunner.commitTransaction.mock.invocationCallOrder[0],
      ).toBeLessThan(stripeService.createRefund.mock.invocationCallOrder[0]);
      // The refund metadata is written after the refund succeeds
      const metadataPayload = updateCalls.find(
        (call) => call[2].paymentMetadata,
      )?.[2];
      const metadata = JSON.parse(metadataPayload?.paymentMetadata ?? '{}') as {
        refunds?: Record<string, { id?: string; amount?: number }>;
      };
      expect(metadata.refunds?.order?.id).toBe('re_123');
      expect(metadata.refunds?.order?.amount).toBe(10000);
    });

    // After an item cancellation took one line, cancelling the rest refunds
    // only what the order still holds
    it('refunds the remainder when part of the order was already refunded', async () => {
      const refundedLine = makeTransactionItem({
        id: 'item-1',
        status: ItemStatus.CANCELLED,
        refundedAt: new Date(),
        refundAmount: 30,
      });
      const openLine = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
        status: ItemStatus.PAID,
      });
      const paidTx = makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        refundedAmount: 30,
        paymentIntentId: 'pi_paid_123',
        paymentStatus: PaymentStatus.PAID,
        items: [refundedLine, openLine],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(openLine));
      stripeService.createRefund.mockResolvedValue({ id: 're_rest' });

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(stripeService.createRefund).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 7000 }),
      );
      expect(queryRunner.manager.increment).toHaveBeenCalledTimes(1);
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-2' },
        'quantity',
        2,
      );
    });

    it('reverts a paid cancellation Stripe refused', async () => {
      const item = makeTransactionItem({ status: ItemStatus.PAID });
      const paidTx = makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        paymentIntentId: 'pi_paid_123',
        paymentStatus: PaymentStatus.PAID,
        items: [item],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne
        .mockResolvedValueOnce(paidTx)
        .mockResolvedValue(
          makeTransaction({
            ...paidTx,
            paymentStatus: PaymentStatus.REFUNDED,
            refundedAmount: 100,
          }),
        );
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));
      stripeService.createRefund.mockRejectedValue(stripeRejection());

      await expect(
        service.cancelTransaction('txn-1', 'buyer-1', 'no longer needed'),
      ).rejects.toThrow(
        new BadRequestException('Refund failed: Charge has been disputed'),
      );
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Transaction,
        'txn-1',
        expect.objectContaining({
          paymentStatus: PaymentStatus.PAID,
          refundedAmount: 0,
        }),
      );
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        TransactionItem,
        { id: In(['item-1']), status: ItemStatus.CANCELLED },
        { status: ItemStatus.PAID, refundedAt: null, refundAmount: null },
      );
      expect(queryRunner.manager.increment).not.toHaveBeenCalled();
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

    // The conditional UPDATE the seller's write goes through
    let shipQuery: Record<
      'update' | 'set' | 'where' | 'andWhere' | 'execute',
      jest.Mock
    >;
    beforeEach(() => {
      shipQuery = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(toUpdateResult(1)),
      };
      transactionItemRepository.createQueryBuilder?.mockReturnValue(shipQuery);
    });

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

      const result = await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
        trackingNumber: 'TH123',
        shippingMethod: 'Grab Express',
      });

      expect(shipQuery.set).toHaveBeenCalledWith(
        expect.objectContaining({
          status: ItemStatus.SHIPPED,
          trackingNumber: 'TH123',
          shippingMethod: 'Grab Express',
          shippedAt: expect.any(Date) as unknown as Date,
        }),
      );
      expect(result?.status).toBe(ItemStatus.SHIPPED);
    });

    // The write used to be unconditional, so a seller acting on a stale
    // page could ship an item the buyer had just cancelled, or keep
    // shipping an order an admin had just refunded
    it('ships only while the item is still paid and the order still paid', async () => {
      transactionItemRepository.findOne?.mockResolvedValue(
        makeTransactionItem({
          id: 'item-1',
          sellerId: 'seller-1',
          status: ItemStatus.PAID,
          transaction: paidParent(),
        }),
      );

      await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
      });

      expect(shipQuery.where).toHaveBeenCalledWith('id = :itemId', {
        itemId: 'item-1',
      });
      expect(shipQuery.andWhere).toHaveBeenCalledWith(
        'status = :currentStatus',
        { currentStatus: ItemStatus.PAID },
      );
      expect(shipQuery.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('parent."paymentStatus" = :paidStatus'),
        { paidStatus: PaymentStatus.PAID },
      );
    });

    it('refuses when the item or order changed after it was read', async () => {
      transactionItemRepository.findOne?.mockResolvedValue(
        makeTransactionItem({
          id: 'item-1',
          sellerId: 'seller-1',
          status: ItemStatus.PAID,
          transaction: paidParent(),
        }),
      );
      // The buyer cancelled the item between the read and the write
      shipQuery.execute.mockResolvedValue(toUpdateResult(0));

      await expect(
        service.updateTransactionItem('item-1', 'seller-1', {
          status: ItemStatus.SHIPPED,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Item can no longer be updated in its current state',
        ),
      );
    });

    it('puts shipping on hold while the payment is disputed', async () => {
      transactionItemRepository.findOne?.mockResolvedValue(
        makeTransactionItem({
          id: 'item-1',
          sellerId: 'seller-1',
          status: ItemStatus.PAID,
          transaction: makeTransaction({
            paymentStatus: PaymentStatus.PAID,
            paymentMetadata: JSON.stringify({ dispute: { id: 'dp_1' } }),
          }),
        }),
      );

      await expect(
        service.updateTransactionItem('item-1', 'seller-1', {
          status: ItemStatus.SHIPPED,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Shipping is on hold: the payment for this order is disputed',
        ),
      );
      expect(shipQuery.execute).not.toHaveBeenCalled();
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

      const before = Date.now();
      await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
        // Backdated well beyond the auto-delivery cutoff
        shippedAt: '2020-01-01T00:00:00.000Z',
      } as Parameters<typeof service.updateTransactionItem>[2]);

      const [patch] = shipQuery.set.mock.calls[0] as [{ shippedAt: Date }];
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
      expect(shipQuery.execute).not.toHaveBeenCalled();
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
      expect(shipQuery.execute).not.toHaveBeenCalled();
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

    // Fulfillment follows the goods: a refunded shipped line is still on
    // its way, a refunded unshipped one is cancelled
    it('counts a refunded line by its status', async () => {
      const result = await findAsAdmin([
        makeTransactionItem({
          id: 'item-1',
          status: ItemStatus.SHIPPED,
          refundedAt: new Date(),
          refundAmount: 240,
        }),
        makeTransactionItem({
          id: 'item-2',
          status: ItemStatus.CANCELLED,
          refundedAt: new Date(),
          refundAmount: 240,
        }),
      ]);
      expect(result.fulfillmentStatus).toBe(FulfillmentStatus.IN_TRANSIT);
      expect(result.fulfillment).toEqual({
        totalItems: 2,
        shipped: 1,
        delivered: 0,
        cancelled: 1,
      });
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

    // An order stays paid while one of its lines is refunded; that line's
    // money went back, so it is not a sale
    it('excludes refunded lines from every figure', async () => {
      const { selected } = await runStats();
      for (const column of selected) {
        expect(column).toContain('item.refundedAt IS NULL');
      }
    });
  });

  describe('getBuyerStats', () => {
    it('counts spending net of refunds on orders that are still paid', async () => {
      const selected: string[] = [];
      const qb: Record<'select' | 'where' | 'getRawOne', jest.Mock> = {
        select: jest.fn(),
        where: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ totalSpent: '60' }),
      };
      qb.select.mockImplementation((columns: string[]) => {
        selected.push(...columns);
        return qb;
      });
      transactionRepository.createQueryBuilder?.mockReturnValue(qb);

      const stats = await service.getBuyerStats('buyer-1');

      expect(selected.find((c) => c.includes('totalSpent'))).toContain(
        'transaction.totalAmount - transaction.refundedAmount',
      );
      expect(stats.totalSpent).toBe(60);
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

  describe('item refunds', () => {
    const paidOrder = (overrides: Partial<Transaction> = {}) =>
      makeTransaction({
        id: 'txn-1',
        totalAmount: 340,
        paymentIntentId: 'pi_paid',
        paymentStatus: PaymentStatus.PAID,
        ...overrides,
      });
    const lineOf = (
      transaction: Transaction,
      overrides: Partial<TransactionItem> = {},
    ) =>
      makeTransactionItem({
        id: 'item-1',
        status: ItemStatus.PAID,
        totalPrice: 240,
        transaction,
        ...overrides,
      });

    // The item read, the row-locked order, the RETURNING row, and how many
    // lines are still open once it is refunded
    const arrange = (
      item: TransactionItem,
      openLinesLeft: number,
      locked: Transaction = item.transaction,
    ) => {
      transactionItemRepository.findOne?.mockResolvedValue(item);
      queryRunner.manager.findOne.mockResolvedValue(locked);
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));
      queryRunner.manager.count.mockResolvedValue(openLinesLeft);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      stripeService.createRefund.mockResolvedValue({
        id: 're_item',
        amount: 24000,
        status: 'succeeded',
      });
      return jest.spyOn(service, 'findOne').mockResolvedValue(locked);
    };

    describe('cancelTransactionItem (buyer)', () => {
      it('cancels the line, refunds its price, then restocks it', async () => {
        const item = lineOf(paidOrder());
        const findOne = arrange(item, 1);

        await service.cancelTransactionItem('item-1', 'buyer-1', 'Too slow');

        expect(itemUpdateQuery.set).toHaveBeenCalledWith({
          status: ItemStatus.CANCELLED,
          refundedAt: expect.any(Date) as unknown as Date,
          refundAmount: 240,
        });
        expect(itemUpdateQuery.where).toHaveBeenCalledWith(
          'status IN (:...statuses)',
          { statuses: [ItemStatus.PAID] },
        );
        expect(itemUpdateQuery.andWhere).toHaveBeenCalledWith(
          'id IN (:...itemIds)',
          { itemIds: ['item-1'] },
        );
        // Another line is still open: the order stays paid
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          Transaction,
          { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
          { refundedAmount: 240 },
        );
        expect(stripeService.createRefund).toHaveBeenCalledWith({
          paymentId: 'pi_paid',
          amount: 24000,
          reason: 'requested_by_customer',
          metadata: {
            transactionId: 'txn-1',
            scope: 'item:item-1',
            note: 'Too slow',
          },
          idempotencyKey: expect.stringMatching(
            /^refund-txn-1-item:item-1-\d+$/,
          ) as unknown as string,
        });
        expect(
          queryRunner.commitTransaction.mock.invocationCallOrder[0],
        ).toBeLessThan(stripeService.createRefund.mock.invocationCallOrder[0]);
        expect(queryRunner.manager.increment).toHaveBeenCalledWith(
          Product,
          { id: 'product-1' },
          'quantity',
          2,
        );
        expect(
          queryRunner.manager.increment.mock.invocationCallOrder[0],
        ).toBeGreaterThan(
          stripeService.createRefund.mock.invocationCallOrder[0],
        );
        // Buyer view of the updated order
        expect(findOne).toHaveBeenCalledWith('txn-1', 'buyer-1');
      });

      it('closes the order as refunded when the last open line goes', async () => {
        arrange(lineOf(paidOrder()), 0);

        await service.cancelTransactionItem('item-1', 'buyer-1', 'Too slow');

        expect(queryRunner.manager.count).toHaveBeenCalledWith(
          TransactionItem,
          {
            where: {
              transactionId: 'txn-1',
              status: Not(In([ItemStatus.CANCELLED, ItemStatus.EXPIRED])),
              refundedAt: IsNull(),
            },
          },
        );
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          Transaction,
          { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
          {
            refundedAmount: 240,
            paymentStatus: PaymentStatus.REFUNDED,
            cancellationReason: 'Too slow',
          },
        );
      });

      it('never refunds more than the order still holds', async () => {
        // A dashboard refund already returned 200 of the 340
        const order = paidOrder({ refundedAmount: 200 });
        arrange(lineOf(order), 1, order);

        await service.cancelTransactionItem('item-1', 'buyer-1');

        expect(stripeService.createRefund).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 14000 }),
        );
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          Transaction,
          { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
          { refundedAmount: 340 },
        );
      });

      it('refuses when the line changed after it was read', async () => {
        arrange(lineOf(paidOrder()), 1);
        itemUpdateQuery.execute.mockReset().mockResolvedValue({ raw: [] });

        await expect(
          service.cancelTransactionItem('item-1', 'buyer-1'),
        ).rejects.toThrow(
          new BadRequestException(
            'Item can no longer be refunded in its current state',
          ),
        );
        expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
        expect(stripeService.createRefund).not.toHaveBeenCalled();
      });

      it('refuses when the order was refunded since it was read', async () => {
        const item = lineOf(paidOrder());
        arrange(item, 1, paidOrder({ paymentStatus: PaymentStatus.REFUNDED }));

        await expect(
          service.cancelTransactionItem('item-1', 'buyer-1'),
        ).rejects.toThrow(
          new BadRequestException(
            'Transaction is no longer refundable in its current state',
          ),
        );
        expect(itemUpdateQuery.set).not.toHaveBeenCalled();
      });

      it('puts the line back when Stripe refuses the refund', async () => {
        const order = paidOrder();
        arrange(lineOf(order), 0);
        queryRunner.manager.findOne
          .mockReset()
          .mockResolvedValueOnce(order)
          .mockResolvedValue(
            paidOrder({
              paymentStatus: PaymentStatus.REFUNDED,
              refundedAmount: 240,
            }),
          );
        stripeService.createRefund.mockRejectedValue(stripeRejection());

        await expect(
          service.cancelTransactionItem('item-1', 'buyer-1', 'Too slow'),
        ).rejects.toThrow(BadRequestException);

        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          Transaction,
          'txn-1',
          {
            refundedAmount: 0,
            paymentStatus: PaymentStatus.PAID,
            cancellationReason: expect.any(Function) as unknown as () => string,
          },
        );
        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          TransactionItem,
          { id: In(['item-1']), status: ItemStatus.CANCELLED },
          { status: ItemStatus.PAID, refundedAt: null, refundAmount: null },
        );
        expect(queryRunner.manager.increment).not.toHaveBeenCalled();
      });

      it.each([
        [
          'an unpaid order',
          { paymentStatus: PaymentStatus.PENDING },
          {},
          'Unpaid orders are cancelled as a whole, not item by item',
        ],
        [
          'a refunded order',
          { paymentStatus: PaymentStatus.REFUNDED },
          {},
          'Cannot cancel items on a transaction that is refunded',
        ],
        [
          'a shipped line',
          {},
          { status: ItemStatus.SHIPPED },
          'Item cannot be cancelled: it has already been shipped',
        ],
        [
          'a cancelled line',
          {},
          { status: ItemStatus.CANCELLED },
          'Item cannot be cancelled while cancelled',
        ],
      ])(
        'refuses %s',
        async (_case, orderOverrides, itemOverrides, message) => {
          transactionItemRepository.findOne?.mockResolvedValue(
            lineOf(paidOrder(orderOverrides), itemOverrides),
          );

          await expect(
            service.cancelTransactionItem('item-1', 'buyer-1'),
          ).rejects.toThrow(new BadRequestException(message));
          expect(queryRunner.startTransaction).not.toHaveBeenCalled();
        },
      );

      it('lets only the buyer cancel', async () => {
        transactionItemRepository.findOne?.mockResolvedValue(
          lineOf(paidOrder()),
        );

        await expect(
          service.cancelTransactionItem('item-1', 'seller-1'),
        ).rejects.toThrow(ForbiddenException);
      });

      it('reports a missing item', async () => {
        transactionItemRepository.findOne?.mockResolvedValue(null);

        await expect(
          service.cancelTransactionItem('nope', 'buyer-1'),
        ).rejects.toThrow(NotFoundException);
      });
    });

    describe('refundTransactionItem (admin)', () => {
      it('records the refund on a shipped line without touching its status or stock', async () => {
        const item = lineOf(paidOrder(), { status: ItemStatus.SHIPPED });
        const findOne = arrange(item, 1);

        await service.refundTransactionItem('item-1', 'admin-1', 'Damaged');

        expect(itemUpdateQuery.set).toHaveBeenCalledWith({
          refundedAt: expect.any(Date) as unknown as Date,
          refundAmount: 240,
        });
        expect(itemUpdateQuery.where).toHaveBeenCalledWith(
          'status IN (:...statuses)',
          { statuses: [ItemStatus.SHIPPED, ItemStatus.DELIVERED] },
        );
        expect(stripeService.createRefund).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 24000 }),
        );
        expect(queryRunner.manager.increment).not.toHaveBeenCalled();
        expect(findOne).toHaveBeenCalledWith(
          'txn-1',
          'admin-1',
          UserRole.ADMIN,
        );
      });

      it('cancels and restocks an unshipped line', async () => {
        arrange(lineOf(paidOrder()), 1);

        await service.refundTransactionItem('item-1', 'admin-1');

        expect(itemUpdateQuery.set).toHaveBeenCalledWith(
          expect.objectContaining({ status: ItemStatus.CANCELLED }),
        );
        expect(queryRunner.manager.increment).toHaveBeenCalledTimes(1);
      });

      it('un-refunds a shipped line when Stripe refuses', async () => {
        const order = paidOrder();
        arrange(lineOf(order, { status: ItemStatus.DELIVERED }), 1);
        stripeService.createRefund.mockRejectedValue(stripeRejection());

        await expect(
          service.refundTransactionItem('item-1', 'admin-1'),
        ).rejects.toThrow(BadRequestException);

        expect(queryRunner.manager.update).toHaveBeenCalledWith(
          TransactionItem,
          { id: In(['item-1']) },
          { refundedAt: null, refundAmount: null },
        );
        // The order was never closed, so it is not reopened
        expect(queryRunner.manager.update).not.toHaveBeenCalledWith(
          Transaction,
          'txn-1',
          expect.objectContaining({ paymentStatus: PaymentStatus.PAID }),
        );
      });

      it.each([
        [
          'a line of an unpaid order',
          { paymentStatus: PaymentStatus.PENDING },
          {},
          'Only items of paid transactions can be refunded',
        ],
        [
          'a line already refunded',
          {},
          { status: ItemStatus.SHIPPED, refundedAt: new Date() },
          'Item has already been refunded',
        ],
        [
          'a cancelled line',
          {},
          { status: ItemStatus.CANCELLED },
          'Item cannot be refunded while cancelled',
        ],
      ])(
        'refuses %s',
        async (_case, orderOverrides, itemOverrides, message) => {
          transactionItemRepository.findOne?.mockResolvedValue(
            lineOf(paidOrder(orderOverrides), itemOverrides),
          );

          await expect(
            service.refundTransactionItem('item-1', 'admin-1'),
          ).rejects.toThrow(new BadRequestException(message));
        },
      );
    });

    describe('cancelOverdueItems (ship-by deadline)', () => {
      it('cancels and refunds lines unshipped 7 days after payment', async () => {
        const item = lineOf(paidOrder());
        arrange(item, 1);
        transactionItemRepository.find?.mockResolvedValue([item]);

        const before = Date.now();
        await service.cancelOverdueItems();

        expect(transactionItemRepository.find).toHaveBeenCalledWith({
          where: {
            status: ItemStatus.PAID,
            refundedAt: IsNull(),
            transaction: {
              paymentStatus: PaymentStatus.PAID,
              shipByDeadline: LessThan(expect.any(Date) as unknown as Date),
            },
          },
          relations: ['transaction'],
        });
        // Compared with now: the deadline itself already includes the 7 days
        const [{ where }] = transactionItemRepository.find?.mock.calls[0] as [
          { where: { transaction: { shipByDeadline: { value: Date } } } },
        ];
        const now = where.transaction.shipByDeadline.value.getTime();
        expect(now).toBeGreaterThanOrEqual(before);
        expect(now - before).toBeLessThan(5000);

        // Same path as the buyer's item cancellation
        expect(itemUpdateQuery.set).toHaveBeenCalledWith(
          expect.objectContaining({ status: ItemStatus.CANCELLED }),
        );
        expect(stripeService.createRefund).toHaveBeenCalledWith(
          expect.objectContaining({
            amount: 24000,
            metadata: expect.objectContaining({
              note: 'Not shipped within 7 days',
            }) as unknown as Record<string, string>,
          }),
        );
      });

      it('leaves a disputed order to the admin', async () => {
        transactionItemRepository.find?.mockResolvedValue([
          lineOf(
            paidOrder({
              paymentMetadata: JSON.stringify({ dispute: { id: 'dp_1' } }),
            }),
          ),
        ]);

        await service.cancelOverdueItems();

        expect(queryRunner.startTransaction).not.toHaveBeenCalled();
        expect(stripeService.createRefund).not.toHaveBeenCalled();
      });

      it('keeps going when one line fails, and never throws', async () => {
        const failing = lineOf(paidOrder(), { id: 'item-1' });
        const next = lineOf(paidOrder(), { id: 'item-2' });
        transactionItemRepository.find?.mockResolvedValue([failing, next]);
        queryRunner.manager.findOne
          .mockRejectedValueOnce(new Error('deadlock detected'))
          .mockResolvedValue(paidOrder());
        itemUpdateQuery.execute.mockResolvedValue(returnedRows(next));
        queryRunner.manager.count.mockResolvedValue(1);
        queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
        stripeService.createRefund.mockResolvedValue({ id: 're_2' });

        await expect(service.cancelOverdueItems()).resolves.toBeUndefined();
        expect(stripeService.createRefund).toHaveBeenCalledTimes(1);
        expect(stripeService.createRefund).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({
              scope: 'item:item-2',
            }) as unknown as Record<string, string>,
          }),
        );
      });

      it('never throws when the lookup fails', async () => {
        transactionItemRepository.find?.mockRejectedValue(new Error('db down'));

        await expect(service.cancelOverdueItems()).resolves.toBeUndefined();
      });
    });
  });

  describe('reconcileChargeRefund (charge.refunded)', () => {
    const charge = (amountRefunded: number, fullyRefunded: boolean) => ({
      chargeId: 'ch_1',
      paymentIntentId: 'pi_paid',
      amountRefunded,
      fullyRefunded,
    });
    const order = (overrides: Partial<Transaction> = {}) =>
      makeTransaction({
        id: 'txn-1',
        totalAmount: 340,
        paymentIntentId: 'pi_paid',
        paymentStatus: PaymentStatus.PAID,
        ...overrides,
      });

    beforeEach(() => {
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
    });

    it('closes the order like an admin refund on a full dashboard refund', async () => {
      const unshipped = makeTransactionItem({ status: ItemStatus.PAID });
      transactionRepository.findOne?.mockResolvedValue(order());
      queryRunner.manager.findOne.mockResolvedValue(order());
      itemUpdateQuery.execute
        .mockResolvedValueOnce(returnedRows(unshipped))
        .mockResolvedValueOnce({ raw: [] });

      await service.reconcileChargeRefund(charge(34000, true));

      expect(transactionRepository.findOne).toHaveBeenCalledWith({
        where: { paymentIntentId: 'pi_paid' },
      });
      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Transaction,
        { id: 'txn-1', paymentStatus: PaymentStatus.PAID },
        {
          paymentStatus: PaymentStatus.REFUNDED,
          refundedAmount: 340,
          cancellationReason: 'Refunded in Stripe',
        },
      );
      expect(itemUpdateQuery.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: ItemStatus.CANCELLED }),
      );
      // The money is already back: restocked in the same transaction
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
      expect(stripeService.createRefund).not.toHaveBeenCalled();
    });

    it('records a partial dashboard refund without touching the items', async () => {
      transactionRepository.findOne?.mockResolvedValue(order());
      queryRunner.manager.findOne.mockResolvedValue(
        order({ refundedAmount: 50 }),
      );

      await service.reconcileChargeRefund(charge(15000, false));

      expect(queryRunner.manager.update).toHaveBeenCalledWith(
        Transaction,
        'txn-1',
        { refundedAmount: 150 },
      );
      expect(itemUpdateQuery.set).not.toHaveBeenCalled();

      const metadataCall = (
        queryRunner.manager.update.mock.calls as [
          unknown,
          unknown,
          { paymentMetadata?: string },
        ][]
      ).find((call) => call[2].paymentMetadata);
      const metadata = JSON.parse(
        metadataCall?.[2].paymentMetadata ?? '{}',
      ) as {
        externalRefunds?: {
          amountRefunded: number;
          previouslyRecorded: number;
        }[];
      };
      expect(metadata.externalRefunds).toEqual([
        expect.objectContaining({
          amountRefunded: 15000,
          previouslyRecorded: 5000,
        }),
      ]);
    });

    // The app commits refundedAmount before calling Stripe, so the event for
    // its own refund finds the money already counted
    it("is a no-op for the app's own refunds", async () => {
      transactionRepository.findOne?.mockResolvedValue(order());
      queryRunner.manager.findOne.mockResolvedValue(
        order({ refundedAmount: 240 }),
      );

      await service.reconcileChargeRefund(charge(24000, false));

      expect(queryRunner.manager.update).not.toHaveBeenCalled();
    });

    it('is a no-op on an order the app already refunded in full', async () => {
      transactionRepository.findOne?.mockResolvedValue(order());
      queryRunner.manager.findOne.mockResolvedValue(
        order({ paymentStatus: PaymentStatus.REFUNDED, refundedAmount: 340 }),
      );

      await service.reconcileChargeRefund(charge(34000, true));

      expect(queryRunner.manager.update).not.toHaveBeenCalled();
    });

    it('ignores refunds of payments that never belonged to an order', async () => {
      transactionRepository.findOne?.mockResolvedValue(null);

      await expect(
        service.reconcileChargeRefund(charge(100, true)),
      ).resolves.toBeUndefined();
      expect(queryRunner.startTransaction).not.toHaveBeenCalled();
    });

    it('leaves an expired order to the orphaned-payment refund', async () => {
      transactionRepository.findOne?.mockResolvedValue(order());
      queryRunner.manager.findOne.mockResolvedValue(
        order({ paymentStatus: PaymentStatus.EXPIRED }),
      );

      await service.reconcileChargeRefund(charge(34000, true));

      expect(queryRunner.manager.update).not.toHaveBeenCalled();
    });
  });

  describe('recordDispute (charge.dispute.created)', () => {
    const dispute = {
      disputeId: 'dp_1',
      chargeId: 'ch_1',
      paymentIntentId: 'pi_paid',
      amount: 34000,
      reason: 'fraudulent',
      status: 'needs_response',
      created: 1790000000,
    };

    it("records the dispute on the order's payment metadata", async () => {
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PAID,
        paymentMetadata: JSON.stringify({ chargeId: 'ch_1' }),
      });
      transactionRepository.findOne?.mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      const errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      await service.recordDispute(dispute);

      const [, id, patch] = queryRunner.manager.update.mock.calls[0] as [
        unknown,
        string,
        { paymentMetadata: string },
      ];
      expect(id).toBe('txn-1');
      expect(JSON.parse(patch.paymentMetadata)).toEqual({
        chargeId: 'ch_1',
        dispute: {
          id: 'dp_1',
          chargeId: 'ch_1',
          amount: 34000,
          reason: 'fraudulent',
          status: 'needs_response',
          openedAt: new Date(1790000000 * 1000).toISOString(),
        },
      });
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining('Payment dispute dp_1'),
      );
      errorLog.mockRestore();
    });

    it('only logs a dispute that matches no order', async () => {
      transactionRepository.findOne?.mockResolvedValue(null);

      await expect(service.recordDispute(dispute)).resolves.toBeUndefined();
      expect(queryRunner.startTransaction).not.toHaveBeenCalled();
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

    const lastCall = (mock: jest.Mock) =>
      mock.mock.invocationCallOrder[mock.mock.invocationCallOrder.length - 1];

    // The stock of a refunded line comes back in its own transaction once
    // the refund went through
    it('reopens a sold-out listing before a paid cancellation restores its stock', async () => {
      const item = makeTransactionItem({ status: ItemStatus.PAID });
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_paid_123',
        paymentStatus: PaymentStatus.PAID,
        items: [item],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({ id: 're_1' });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(queryRunner.manager.update).toHaveBeenCalledWith(...reopenCall);
      const reopenedAt = (
        queryRunner.manager.update.mock.calls as unknown[][]
      ).findIndex((call) => call[0] === Product);
      expect(
        queryRunner.manager.update.mock.invocationCallOrder[reopenedAt],
      ).toBeLessThan(firstCall(queryRunner.manager.increment));
      expect(
        queryRunner.manager.update.mock.invocationCallOrder[reopenedAt],
      ).toBeGreaterThan(firstCall(stripeService.createRefund));
      expect(firstCall(saleStatusQuery.execute)).toBeLessThan(
        lastCall(queryRunner.commitTransaction),
      );
    });

    // A pending order only held the listing; a SOLD one was the seller's call
    it('does not reopen listings when an unpaid order is cancelled', async () => {
      const item = makeTransactionItem();
      const pendingTx = makeTransaction({
        id: 'txn-1',
        paymentStatus: PaymentStatus.PENDING,
        items: [item],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(pendingTx);
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute.mockResolvedValueOnce(returnedRows(item));

      await service.cancelTransaction('txn-1', 'buyer-1');

      expect(queryRunner.manager.update).not.toHaveBeenCalledWith(
        ...reopenCall,
      );
      // Its RESERVED listing still goes back to ACTIVE via the sync, inside
      // the cancelling transaction
      expect(firstCall(saleStatusQuery.execute)).toBeLessThan(committedAt());
    });

    it('reopens only the listings of unshipped items on an admin refund', async () => {
      const unshipped = makeTransactionItem({ status: ItemStatus.PAID });
      const shipped = makeTransactionItem({
        id: 'item-2',
        productId: 'product-2',
        status: ItemStatus.SHIPPED,
      });
      const paidTx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_done_123',
        paymentStatus: PaymentStatus.PAID,
        items: [unshipped, shipped],
      });
      jest.spyOn(service, 'findOne').mockResolvedValue(paidTx);
      queryRunner.manager.findOne.mockResolvedValue(paidTx);
      stripeService.createRefund.mockResolvedValue({ id: 're_admin_1' });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));
      itemUpdateQuery.execute
        .mockResolvedValueOnce(returnedRows(unshipped))
        .mockResolvedValueOnce(returnedRows(shipped));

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
