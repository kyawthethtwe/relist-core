import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  DataSource,
  In,
  LessThan,
  MoreThanOrEqual,
  Repository,
  UpdateResult,
} from 'typeorm';
import { Product } from '../products/entities/product.entity';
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
import { Transaction, TransactionStatus } from './entities/transaction.entity';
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
    status: TransactionStatus.PENDING,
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
    };
  };

  beforeEach(async () => {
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
          },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn() },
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
    it('rejects direct update to PAID status', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(
          makeTransaction({ status: TransactionStatus.PENDING }),
        );

      await expect(
        service.updateTransaction('txn-1', { status: TransactionStatus.PAID }),
      ).rejects.toThrow(
        new BadRequestException(
          'PAID status is managed by payment confirmation flow',
        ),
      );
    });

    it('issues a Stripe refund when moving COMPLETED to REFUNDED', async () => {
      const completedTx = makeTransaction({
        id: 'txn-1',
        totalAmount: 100,
        paymentIntentId: 'pi_done_123',
        status: TransactionStatus.COMPLETED,
      });
      const refundedTx = makeTransaction({
        ...completedTx,
        status: TransactionStatus.REFUNDED,
      });

      jest
        .spyOn(service, 'findOne')
        .mockResolvedValueOnce(completedTx)
        .mockResolvedValueOnce(refundedTx);
      stripeService.createRefund.mockResolvedValue({
        id: 're_admin_1',
        amount: 10000,
        status: 'succeeded',
        reason: 'requested_by_customer',
      });
      queryRunner.manager.update.mockResolvedValue(toUpdateResult(1));

      const result = await service.updateTransaction('txn-1', {
        status: TransactionStatus.REFUNDED,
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
        { id: 'txn-1', status: TransactionStatus.COMPLETED },
        {
          status: TransactionStatus.REFUNDED,
          cancellationReason: 'admin refund',
        },
      );
      expect(result.status).toBe(TransactionStatus.REFUNDED);
    });

    it('rejects REFUNDED transition when the transaction was never completed', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(makeTransaction({ status: TransactionStatus.PAID }));

      await expect(
        service.updateTransaction('txn-1', {
          status: TransactionStatus.REFUNDED,
        }),
      ).rejects.toThrow(BadRequestException);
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
        status: TransactionStatus.PENDING,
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
        status: TransactionStatus.PENDING,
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
  });

  describe('confirmPayment', () => {
    it('allows only buyer in direct confirmation path', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        status: TransactionStatus.PENDING,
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
        status: TransactionStatus.PENDING,
      });
      const paidTx = makeTransaction({
        ...tx,
        status: TransactionStatus.PAID,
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
        { id: tx.id, status: TransactionStatus.PENDING },
        expect.objectContaining({
          status: TransactionStatus.PAID,
        }),
      );
      expect(queryRunner.manager.update).toHaveBeenNthCalledWith(
        2,
        TransactionItem,
        { transactionId: tx.id, status: ItemStatus.PENDING },
        { status: ItemStatus.PAID },
      );
      expect(result.status).toBe(TransactionStatus.PAID);
    });

    it('rejects confirmation when transaction was already transitioned', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        buyerId: 'buyer-1',
        paymentIntentId: 'pi_123',
        status: TransactionStatus.PENDING,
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
  });

  describe('confirmPaymentFromWebhook', () => {
    it('does not require buyer context and still uses same transition checks', async () => {
      const tx = makeTransaction({
        id: 'txn-1',
        paymentIntentId: 'pi_123',
        status: TransactionStatus.PENDING,
      });
      const paidTx = makeTransaction({
        ...tx,
        status: TransactionStatus.PAID,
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

      const result = await service.confirmPaymentFromWebhook(tx.id, 'pi_123');
      expect(result.status).toBe(TransactionStatus.PAID);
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
        status: TransactionStatus.PENDING,
        items: [item],
      });
      const cancelledTx = makeTransaction({
        ...pendingTx,
        status: TransactionStatus.CANCELLED,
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
        { id: pendingTx.id, status: TransactionStatus.PENDING },
        {
          status: TransactionStatus.CANCELLED,
          cancellationReason: 'changed mind',
        },
      );
      expect(queryRunner.manager.increment).toHaveBeenCalledWith(
        Product,
        { id: 'product-1' },
        'quantity',
        2,
      );
      expect(result.status).toBe(TransactionStatus.CANCELLED);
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
        status: TransactionStatus.PAID,
        items: [item],
      });
      const refundedTx = makeTransaction({
        ...paidTx,
        status: TransactionStatus.REFUNDED,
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
          { status?: TransactionStatus; paymentMetadata?: string },
        ]
      >;
      // First update flips the status under the atomic guard...
      expect(updateCalls[0][2].status).toBe(TransactionStatus.REFUNDED);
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
        status: TransactionStatus.PAID,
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
    it('allows a seller to ship a paid item directly and auto-sets shippedAt', async () => {
      const paidItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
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
          shippedAt: expect.any(String) as unknown as string,
        }),
      );
      expect(result?.status).toBe(ItemStatus.SHIPPED);
    });

    it('rejects invalid item transitions', async () => {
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
          'Invalid item status transition from paid to delivered',
        ),
      );
    });

    it('moves the parent to SHIPPING when only some items have shipped', async () => {
      const shippedItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.PAID,
      });
      transactionItemRepository.findOne
        ?.mockResolvedValueOnce(shippedItem)
        .mockResolvedValueOnce(
          makeTransactionItem({ ...shippedItem, status: ItemStatus.SHIPPED }),
        );
      transactionItemRepository.update?.mockResolvedValue(toUpdateResult(1));
      // One item shipped, another seller's item still paid
      transactionItemRepository.find?.mockResolvedValue([
        makeTransactionItem({ id: 'item-1', status: ItemStatus.SHIPPED }),
        makeTransactionItem({
          id: 'item-2',
          sellerId: 'seller-2',
          status: ItemStatus.PAID,
        }),
      ]);

      await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.SHIPPED,
      });

      expect(transactionRepository.update).toHaveBeenCalledWith(
        {
          id: 'txn-1',
          status: In([TransactionStatus.PAID, TransactionStatus.SHIPPING]),
        },
        { status: TransactionStatus.SHIPPING },
      );
    });

    it('completes the parent when all non-cancelled items are delivered', async () => {
      const shippedItem = makeTransactionItem({
        id: 'item-1',
        sellerId: 'seller-1',
        status: ItemStatus.SHIPPED,
      });
      transactionItemRepository.findOne
        ?.mockResolvedValueOnce(shippedItem)
        .mockResolvedValueOnce(
          makeTransactionItem({ ...shippedItem, status: ItemStatus.DELIVERED }),
        );
      transactionItemRepository.update?.mockResolvedValue(toUpdateResult(1));
      // Cancelled items must not block completion
      transactionItemRepository.find?.mockResolvedValue([
        makeTransactionItem({ id: 'item-1', status: ItemStatus.DELIVERED }),
        makeTransactionItem({ id: 'item-2', status: ItemStatus.CANCELLED }),
      ]);

      await service.updateTransactionItem('item-1', 'seller-1', {
        status: ItemStatus.DELIVERED,
      });

      expect(transactionRepository.update).toHaveBeenCalledWith(
        {
          id: 'txn-1',
          status: In([TransactionStatus.PAID, TransactionStatus.SHIPPING]),
        },
        { status: TransactionStatus.COMPLETED },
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

  describe('expirePendingTransactions', () => {
    it('expires pending transactions and restores stock once transitioned', async () => {
      const expiredPendingTx = makeTransaction({
        id: 'txn-1',
        status: TransactionStatus.PENDING,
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
          status: TransactionStatus.PENDING,
          expiresAt: LessThan(expect.any(Date)),
        },
        {
          status: TransactionStatus.EXPIRED,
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
        status: TransactionStatus.PENDING,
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
        status: TransactionStatus.PENDING,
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
        status: TransactionStatus.PENDING,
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
});
