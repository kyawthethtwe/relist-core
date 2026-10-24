import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  ItemStatus,
  TransactionItem,
} from './entities/transaction-item.entity';
import { PaymentStatus } from './entities/transaction.entity';
import { TransactionService } from './transaction.service';

export interface DeliveryRunResult {
  delivered: number;
  shipped: number;
  returned: number;
  // Lines left where they were: disputed orders, and returns whose refund
  // did not go through (retried on the next run)
  skipped: number;
}

export const SIMULATED_CARRIER = 'Relist Delivery';

// There is no carrier integration, so delivery is simulated. Every day at
// 11:00 Bangkok time each line moves one step: shipped lines are delivered,
// paid (processing) lines ship with a generated tracking number, and
// requested returns are refunded and put back on sale. An order paid on
// Monday ships on Tuesday and arrives on Wednesday. Admins can start the
// same run from POST /transaction/delivery/run.
@Injectable()
export class DeliverySimulationService {
  private readonly logger = new Logger(DeliverySimulationService.name);
  // One run at a time in this process. Each step is guarded on the status
  // it moves from, so an overlap would not move a line twice either.
  private running = false;

  constructor(
    @InjectRepository(TransactionItem)
    private transactionItemRepository: Repository<TransactionItem>,
    private transactionService: TransactionService,
  ) {}

  @Cron('0 11 * * *', { name: 'delivery-simulation', timeZone: 'Asia/Bangkok' })
  async runScheduled(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      this.logger.error('Delivery run failed:', error);
    }
  }

  async run(): Promise<DeliveryRunResult> {
    if (this.running) {
      throw new ConflictException('A delivery run is already in progress');
    }
    this.running = true;
    try {
      const result = await this.moveItems();
      this.logger.log(
        `Delivery run: ${result.delivered} delivered, ${result.shipped} shipped, ` +
          `${result.returned} returned, ${result.skipped} skipped`,
      );
      return result;
    } finally {
      this.running = false;
    }
  }

  private async moveItems(): Promise<DeliveryRunResult> {
    // Read once before anything moves, so a line moves one step per run
    const items = await this.transactionItemRepository.find({
      where: {
        status: In([
          ItemStatus.PROCESSING,
          ItemStatus.SHIPPED,
          ItemStatus.RETURN_REQUESTED,
        ]),
      },
      relations: ['transaction'],
    });

    const held = items.filter((item) =>
      this.transactionService.isOnHold(item.transaction),
    );
    const movable = items.filter((item) => !held.includes(item));
    const withStatus = (status: ItemStatus) =>
      movable.filter((item) => item.status === status);

    const now = new Date();
    const delivered = await this.advance(
      withStatus(ItemStatus.SHIPPED),
      ItemStatus.SHIPPED,
      { status: ItemStatus.DELIVERED, deliveredAt: now },
    );
    const shipped = await this.advance(
      withStatus(ItemStatus.PROCESSING).filter(
        (item) => item.transaction.paymentStatus === PaymentStatus.PAID,
      ),
      ItemStatus.PROCESSING,
      {
        status: ItemStatus.SHIPPED,
        shippedAt: now,
        shippingMethod: SIMULATED_CARRIER,
        // Derived from the line's id, so it is unique without a lookup
        trackingNumber: () =>
          `'RLX-' || upper(left(replace(id::text, '-', ''), 10))`,
      },
    );

    let returned = 0;
    let failedReturns = 0;
    for (const item of withStatus(ItemStatus.RETURN_REQUESTED)) {
      try {
        await this.transactionService.completeReturn(item);
        returned++;
      } catch (error) {
        failedReturns++;
        this.logger.error(
          `Could not complete the return of item ${item.id}:`,
          error,
        );
      }
    }

    return {
      delivered,
      shipped,
      returned,
      skipped: held.length + failedReturns,
    };
  }

  // Guarded on the status the lines were read in: one the buyer cancelled
  // or an admin refunded since is left alone
  private async advance(
    items: TransactionItem[],
    from: ItemStatus,
    set: Parameters<Repository<TransactionItem>['update']>[1],
  ): Promise<number> {
    if (!items.length) return 0;
    const result = await this.transactionItemRepository.update(
      { id: In(items.map((item) => item.id)), status: from },
      set,
    );
    return result.affected ?? 0;
  }
}
