import { Test, TestingModule } from '@nestjs/testing';
import { UserRole } from '../users/entities/user/user.entity';
import { TransactionController } from './transaction.controller';
import { CreatePaymentIntentDto } from './dto/payment-intent.dto';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { DeliverySimulationService } from './delivery-simulation.service';
import { TransactionService } from './transaction.service';

describe('TransactionController', () => {
  let controller: TransactionController;
  let deliverySimulationService: { run: jest.Mock };
  let transactionService: {
    createTransaction: jest.Mock;
    findAll: jest.Mock;
    getSaleItems: jest.Mock;
    getBuyerStats: jest.Mock;
    getSellerStats: jest.Mock;
    findOne: jest.Mock;
    updateTransaction: jest.Mock;
    cancelTransaction: jest.Mock;
    cancelTransactionItem: jest.Mock;
    refundTransactionItem: jest.Mock;
    requestReturn: jest.Mock;
    createPaymentIntent: jest.Mock;
    confirmPayment: jest.Mock;
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [TransactionController],
      providers: [
        {
          provide: TransactionService,
          useValue: {
            createTransaction: jest.fn(),
            findAll: jest.fn(),
            getSaleItems: jest.fn(),
            getBuyerStats: jest.fn(),
            getSellerStats: jest.fn(),
            findOne: jest.fn(),
            updateTransaction: jest.fn(),
            cancelTransaction: jest.fn(),
            cancelTransactionItem: jest.fn(),
            refundTransactionItem: jest.fn(),
            requestReturn: jest.fn(),
            createPaymentIntent: jest.fn(),
            confirmPayment: jest.fn(),
          },
        },
        {
          provide: DeliverySimulationService,
          useValue: { run: jest.fn() },
        },
      ],
    }).compile();

    controller = module.get<TransactionController>(TransactionController);
    transactionService = module.get(TransactionService);
    deliverySimulationService = module.get(DeliverySimulationService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes authenticated user id to createTransaction', async () => {
    const dto: CreateTransactionDto = {
      items: [{ productId: 'product-1', quantity: 1 }],
      shippingInfo: {
        recipientName: 'Buyer',
        phone: '+660000000',
        address: 'Bangkok',
      },
    };
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.createTransaction(dto, req as never);
    expect(transactionService.createTransaction).toHaveBeenCalledWith(
      'buyer-1',
      dto,
    );
  });

  it('passes requester context to findOne', async () => {
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.findOne('txn-1', req as never);
    expect(transactionService.findOne).toHaveBeenCalledWith(
      'txn-1',
      'buyer-1',
      UserRole.USER,
    );
  });

  it('passes requester context to updateTransaction', async () => {
    const dto: UpdateTransactionDto = { cancellationReason: 'updated' };
    const req = {
      user: { id: 'admin-1', role: UserRole.ADMIN },
    };

    await controller.updateTransaction('txn-1', dto, req as never);
    expect(transactionService.updateTransaction).toHaveBeenCalledWith(
      'txn-1',
      dto,
      'admin-1',
      UserRole.ADMIN,
    );
  });

  it('passes authenticated user to cancelTransaction', async () => {
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.cancelTransaction('txn-1', req as never, {
      reason: 'changed mind',
    });
    expect(transactionService.cancelTransaction).toHaveBeenCalledWith(
      'txn-1',
      'buyer-1',
      'changed mind',
    );
  });

  it('cancels without a body', async () => {
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.cancelTransaction('txn-1', req as never);
    expect(transactionService.cancelTransaction).toHaveBeenCalledWith(
      'txn-1',
      'buyer-1',
      undefined,
    );
  });

  it('passes the buyer to cancelTransactionItem', async () => {
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.cancelTransactionItem('item-1', req as never, {
      reason: 'Too slow',
    });
    expect(transactionService.cancelTransactionItem).toHaveBeenCalledWith(
      'item-1',
      'buyer-1',
      'Too slow',
    );
  });

  it('passes the admin to refundTransactionItem', async () => {
    const req = {
      user: { id: 'admin-1', role: UserRole.ADMIN },
    };

    await controller.refundTransactionItem('item-1', req as never, {});
    expect(transactionService.refundTransactionItem).toHaveBeenCalledWith(
      'item-1',
      'admin-1',
      undefined,
    );
  });

  it('passes user id to createPaymentIntent', async () => {
    const dto: CreatePaymentIntentDto = { transactionId: 'txn-1' };
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.createPaymentIntent(dto, req as never);
    expect(transactionService.createPaymentIntent).toHaveBeenCalledWith(
      dto,
      'buyer-1',
    );
  });

  it('passes user id to confirmPayment', async () => {
    const req = {
      user: { id: 'buyer-1', role: UserRole.USER },
    };

    await controller.confirmPayment('txn-1', 'pi_123', req as never);
    expect(transactionService.confirmPayment).toHaveBeenCalledWith(
      'txn-1',
      'pi_123',
      'buyer-1',
    );
  });

  it('returns combined buyer/seller stats in getMyStats', async () => {
    const req = {
      user: { id: 'user-1', role: UserRole.USER },
    };
    const buyerStats = {
      totalPurchases: 2,
      totalSpent: 300,
      pendingOrders: 1,
      completedOrders: 1,
    };
    const sellerStats = {
      totalSales: 4,
      totalRevenue: 1000,
      totalCommission: 50,
      pendingOrders: 2,
      completedOrders: 2,
    };
    transactionService.getBuyerStats.mockResolvedValue(buyerStats);
    transactionService.getSellerStats.mockResolvedValue(sellerStats);

    const result = await controller.getMyStats(req as never);

    expect(result).toEqual({
      buyer: buyerStats,
      seller: sellerStats,
    });
  });

  it('passes the buyer and reason to requestReturn', async () => {
    const req = { user: { id: 'buyer-1', role: UserRole.USER } };

    await controller.requestReturn('item-1', req as never, {
      reason: 'Not as described',
    });
    expect(transactionService.requestReturn).toHaveBeenCalledWith(
      'item-1',
      'buyer-1',
      'Not as described',
    );
  });

  it('starts a delivery run and returns its counts', async () => {
    const counts = { delivered: 1, shipped: 2, returned: 0, skipped: 0 };
    deliverySimulationService.run.mockResolvedValue(counts);

    await expect(controller.runDelivery()).resolves.toEqual(counts);
  });
});
