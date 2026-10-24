import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, UpdateResult } from 'typeorm';
import {
  DeliverySimulationService,
  SIMULATED_CARRIER,
} from './delivery-simulation.service';
import {
  ItemStatus,
  TransactionItem,
} from './entities/transaction-item.entity';
import { PaymentStatus, Transaction } from './entities/transaction.entity';
import { TransactionService } from './transaction.service';

const line = (
  id: string,
  status: ItemStatus,
  transaction: Partial<Transaction> = {},
): TransactionItem =>
  ({
    id,
    status,
    transactionId: transaction.id ?? 'txn-1',
    transaction: {
      id: 'txn-1',
      paymentStatus: PaymentStatus.PAID,
      ...transaction,
    },
  }) as TransactionItem;

const disputed = {
  id: 'txn-2',
  paymentMetadata: JSON.stringify({ dispute: { id: 'dp_1' } }),
};

describe('DeliverySimulationService', () => {
  let service: DeliverySimulationService;
  let repository: { find: jest.Mock; update: jest.Mock };
  let transactionService: { isOnHold: jest.Mock; completeReturn: jest.Mock };

  beforeEach(async () => {
    repository = {
      find: jest.fn().mockResolvedValue([]),
      update: jest
        .fn()
        .mockImplementation((criteria: { id: { value: string[] } }) =>
          Promise.resolve({
            affected: criteria.id.value.length,
          } as UpdateResult),
        ),
    };
    transactionService = {
      isOnHold: jest.fn(
        (transaction?: Transaction) => !!transaction?.paymentMetadata,
      ),
      completeReturn: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeliverySimulationService,
        { provide: getRepositoryToken(TransactionItem), useValue: repository },
        { provide: TransactionService, useValue: transactionService },
      ],
    }).compile();

    service = module.get(DeliverySimulationService);
  });

  it('moves every line one step: delivers, ships, completes returns', async () => {
    const returning = line('item-3', ItemStatus.RETURN_REQUESTED);
    repository.find.mockResolvedValue([
      line('item-1', ItemStatus.SHIPPED),
      line('item-2', ItemStatus.PROCESSING),
      returning,
    ]);

    const result = await service.run();

    expect(result).toEqual({
      delivered: 1,
      shipped: 1,
      returned: 1,
      skipped: 0,
    });
    expect(repository.update).toHaveBeenNthCalledWith(
      1,
      { id: In(['item-1']), status: ItemStatus.SHIPPED },
      {
        status: ItemStatus.DELIVERED,
        deliveredAt: expect.any(Date) as unknown as Date,
      },
    );
    expect(repository.update).toHaveBeenNthCalledWith(
      2,
      { id: In(['item-2']), status: ItemStatus.PROCESSING },
      expect.objectContaining({
        status: ItemStatus.SHIPPED,
        shippedAt: expect.any(Date) as unknown as Date,
        shippingMethod: SIMULATED_CARRIER,
      }),
    );
    expect(transactionService.completeReturn).toHaveBeenCalledWith(returning);
  });

  // Delivering first means a line shipped in this run is not also
  // delivered in it
  it('reads the lines once, before anything moves', async () => {
    repository.find.mockResolvedValue([line('item-1', ItemStatus.PROCESSING)]);

    const result = await service.run();

    expect(repository.find).toHaveBeenCalledTimes(1);
    expect(result.delivered).toBe(0);
    expect(result.shipped).toBe(1);
  });

  it('generates the tracking number in the database from the line id', async () => {
    repository.find.mockResolvedValue([line('item-1', ItemStatus.PROCESSING)]);

    await service.run();

    const [, set] = repository.update.mock.calls[0] as [
      unknown,
      { trackingNumber: () => string },
    ];
    expect(set.trackingNumber()).toBe(
      `'RLX-' || upper(left(replace(id::text, '-', ''), 10))`,
    );
  });

  it('leaves disputed orders where they are', async () => {
    repository.find.mockResolvedValue([
      line('item-1', ItemStatus.SHIPPED, disputed),
      line('item-2', ItemStatus.PROCESSING, disputed),
      line('item-3', ItemStatus.RETURN_REQUESTED, disputed),
    ]);

    const result = await service.run();

    expect(result).toEqual({
      delivered: 0,
      shipped: 0,
      returned: 0,
      skipped: 3,
    });
    expect(repository.update).not.toHaveBeenCalled();
    expect(transactionService.completeReturn).not.toHaveBeenCalled();
  });

  it('only ships lines of orders that are still paid', async () => {
    repository.find.mockResolvedValue([
      line('item-1', ItemStatus.PROCESSING, {
        paymentStatus: PaymentStatus.REFUNDED,
      }),
    ]);

    const result = await service.run();

    expect(result.shipped).toBe(0);
    expect(repository.update).not.toHaveBeenCalled();
  });

  // A buyer cancellation that landed between the read and the write
  it('counts only the lines the guarded update moved', async () => {
    repository.find.mockResolvedValue([
      line('item-1', ItemStatus.PROCESSING),
      line('item-2', ItemStatus.PROCESSING),
    ]);
    repository.update.mockResolvedValue({ affected: 1 } as UpdateResult);

    const result = await service.run();

    expect(result.shipped).toBe(1);
  });

  it('keeps going when a return fails, and counts it as skipped', async () => {
    const failing = line('item-1', ItemStatus.RETURN_REQUESTED);
    const next = line('item-2', ItemStatus.RETURN_REQUESTED);
    repository.find.mockResolvedValue([failing, next]);
    transactionService.completeReturn.mockRejectedValueOnce(
      new Error('Refund failed'),
    );

    const result = await service.run();

    expect(transactionService.completeReturn).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      delivered: 0,
      shipped: 0,
      returned: 1,
      skipped: 1,
    });
  });

  it('refuses to start while a run is in progress', async () => {
    let finishRead: (items: TransactionItem[]) => void = () => undefined;
    repository.find.mockReturnValue(
      new Promise<TransactionItem[]>((resolve) => (finishRead = resolve)),
    );

    const first = service.run();
    await expect(service.run()).rejects.toThrow(ConflictException);

    finishRead([]);
    await first;
    // Free again once it finished
    repository.find.mockResolvedValue([]);
    await expect(service.run()).resolves.toEqual({
      delivered: 0,
      shipped: 0,
      returned: 0,
      skipped: 0,
    });
  });

  it('never throws from the scheduled run', async () => {
    repository.find.mockRejectedValue(new Error('db down'));

    await expect(service.runScheduled()).resolves.toBeUndefined();
  });
});
