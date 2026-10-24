import { BadRequestException } from '@nestjs/common';
import { RawBodyRequest } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Request } from 'express';
import Stripe from 'stripe';
import { TransactionService } from '../transaction/transaction.service';
import { StripeService } from './stripe.service';

jest.mock(
  'src/auth/decorators/public.decorator',
  () => ({
    Public: () => () => undefined,
  }),
  { virtual: true },
);

const makeRequest = (rawBody?: Buffer): RawBodyRequest<Request> =>
  ({ rawBody }) as unknown as RawBodyRequest<Request>;

const makeEvent = (overrides: Record<string, unknown> = {}): Stripe.Event =>
  ({
    id: 'evt_1',
    object: 'event',
    api_version: '2025-08-27.basil',
    created: 1700000000,
    data: { object: {} },
    livemode: false,
    pending_webhooks: 0,
    request: {
      id: null,
      idempotency_key: null,
    },
    type: 'payment_intent.succeeded',
    ...overrides,
  }) as Stripe.Event;

const asStripeEvent = (event: unknown): Stripe.Event => event as Stripe.Event;

describe('StripeWebhookController', () => {
  let controller: {
    handleWebhook: (
      req: RawBodyRequest<Request>,
      signature: string,
    ) => Promise<{ received: boolean }>;
  };
  let controllerClass: new (...args: never[]) => object;
  let stripeService: { constructWebhookEvent: jest.Mock };
  let transactionService: {
    confirmPaymentFromWebhook: jest.Mock;
    reconcileChargeRefund: jest.Mock;
    recordDispute: jest.Mock;
  };

  beforeEach(async () => {
    const moduleImport = await import('./stripe-webhook.controller');
    controllerClass = moduleImport.StripeWebhookController as unknown as new (
      ...args: never[]
    ) => object;

    const module: TestingModule = await Test.createTestingModule({
      controllers: [controllerClass as never],
      providers: [
        {
          provide: StripeService,
          useValue: {
            constructWebhookEvent: jest.fn(),
          },
        },
        {
          provide: TransactionService,
          useValue: {
            confirmPaymentFromWebhook: jest.fn(),
            reconcileChargeRefund: jest.fn(),
            recordDispute: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get(controllerClass as never);
    stripeService = module.get(StripeService);
    transactionService = module.get(TransactionService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('rejects webhook when rawBody is missing', async () => {
    await expect(
      controller.handleWebhook(makeRequest(undefined), 'sig_123'),
    ).rejects.toThrow(
      new BadRequestException('Webhook error: Missing raw body for webhook'),
    );
  });

  it('rejects webhook when signature header is missing', async () => {
    await expect(
      controller.handleWebhook(makeRequest(Buffer.from('{}')), ''),
    ).rejects.toThrow(
      new BadRequestException('Webhook error: Missing Stripe signature header'),
    );
  });

  it('handles payment_intent.succeeded and confirms transaction by metadata', async () => {
    const event = asStripeEvent(
      makeEvent({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_123',
            object: 'payment_intent',
            metadata: {
              transactionId: 'txn_123',
            },
          },
        },
      }),
    );

    stripeService.constructWebhookEvent.mockReturnValue(event);
    transactionService.confirmPaymentFromWebhook.mockResolvedValue(undefined);

    const result = await controller.handleWebhook(
      makeRequest(Buffer.from('{"id":"evt_1"}')),
      'sig_123',
    );

    expect(stripeService.constructWebhookEvent).toHaveBeenCalledWith({
      payload: Buffer.from('{"id":"evt_1"}'),
      signature: 'sig_123',
    });
    expect(transactionService.confirmPaymentFromWebhook).toHaveBeenCalledWith(
      'txn_123',
      'pi_123',
    );
    expect(result).toEqual({ received: true });
  });

  it('ignores payment_intent.succeeded without transactionId metadata', async () => {
    const event = asStripeEvent(
      makeEvent({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_123',
            object: 'payment_intent',
            metadata: {},
          },
        },
      }),
    );

    stripeService.constructWebhookEvent.mockReturnValue(event);

    const result = await controller.handleWebhook(
      makeRequest(Buffer.from('{"id":"evt_1"}')),
      'sig_123',
    );

    expect(transactionService.confirmPaymentFromWebhook).not.toHaveBeenCalled();
    expect(result).toEqual({ received: true });
  });

  it('accepts payment_intent.payment_failed without confirming payment', async () => {
    const event = asStripeEvent(
      makeEvent({
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_failed',
            object: 'payment_intent',
            metadata: {
              transactionId: 'txn_123',
            },
          },
        },
      }),
    );
    stripeService.constructWebhookEvent.mockReturnValue(event);

    const result = await controller.handleWebhook(
      makeRequest(Buffer.from('{"id":"evt_1"}')),
      'sig_123',
    );

    expect(transactionService.confirmPaymentFromWebhook).not.toHaveBeenCalled();
    expect(result).toEqual({ received: true });
  });

  const deliver = async (event: Stripe.Event) => {
    stripeService.constructWebhookEvent.mockReturnValue(event);
    return controller.handleWebhook(
      makeRequest(Buffer.from('{"id":"evt_1"}')),
      'sig_123',
    );
  };

  // Refunds made in the Stripe dashboard reach the order only through here
  it('reconciles charge.refunded against the order', async () => {
    const result = await deliver(
      asStripeEvent(
        makeEvent({
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_1',
              object: 'charge',
              payment_intent: 'pi_123',
              amount: 34000,
              amount_refunded: 10000,
              refunded: false,
            },
          },
        }),
      ),
    );

    expect(transactionService.reconcileChargeRefund).toHaveBeenCalledWith({
      chargeId: 'ch_1',
      paymentIntentId: 'pi_123',
      amountRefunded: 10000,
      fullyRefunded: false,
    });
    expect(result).toEqual({ received: true });
  });

  it('accepts expanded payment intents on a charge', async () => {
    await deliver(
      asStripeEvent(
        makeEvent({
          type: 'charge.refunded',
          data: {
            object: {
              id: 'ch_1',
              object: 'charge',
              payment_intent: { id: 'pi_123', object: 'payment_intent' },
              amount_refunded: 34000,
              refunded: true,
            },
          },
        }),
      ),
    );

    expect(transactionService.reconcileChargeRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentIntentId: 'pi_123',
        fullyRefunded: true,
      }),
    );
  });

  it('skips a refunded charge with no payment intent', async () => {
    const result = await deliver(
      asStripeEvent(
        makeEvent({
          type: 'charge.refunded',
          data: {
            object: { id: 'ch_1', object: 'charge', payment_intent: null },
          },
        }),
      ),
    );

    expect(transactionService.reconcileChargeRefund).not.toHaveBeenCalled();
    expect(result).toEqual({ received: true });
  });

  it('records charge.dispute.created on the order', async () => {
    await deliver(
      asStripeEvent(
        makeEvent({
          type: 'charge.dispute.created',
          data: {
            object: {
              id: 'dp_1',
              object: 'dispute',
              charge: 'ch_1',
              payment_intent: 'pi_123',
              amount: 34000,
              reason: 'fraudulent',
              status: 'needs_response',
              created: 1790000000,
            },
          },
        }),
      ),
    );

    expect(transactionService.recordDispute).toHaveBeenCalledWith({
      disputeId: 'dp_1',
      chargeId: 'ch_1',
      paymentIntentId: 'pi_123',
      amount: 34000,
      reason: 'fraudulent',
      status: 'needs_response',
      created: 1790000000,
    });
  });

  it('only logs payment_intent.canceled', async () => {
    const result = await deliver(
      asStripeEvent(
        makeEvent({
          type: 'payment_intent.canceled',
          data: {
            object: {
              id: 'pi_123',
              object: 'payment_intent',
              metadata: { transactionId: 'txn_123' },
              cancellation_reason: 'abandoned',
            },
          },
        }),
      ),
    );

    expect(transactionService.confirmPaymentFromWebhook).not.toHaveBeenCalled();
    expect(transactionService.reconcileChargeRefund).not.toHaveBeenCalled();
    expect(result).toEqual({ received: true });
  });

  // A transient failure must reach Stripe as a 5xx so the event is retried
  it('lets a reconciliation failure propagate', async () => {
    transactionService.reconcileChargeRefund.mockRejectedValue(
      new Error('connection reset'),
    );

    await expect(
      deliver(
        asStripeEvent(
          makeEvent({
            type: 'charge.refunded',
            data: {
              object: {
                id: 'ch_1',
                object: 'charge',
                payment_intent: 'pi_123',
                amount_refunded: 100,
                refunded: false,
              },
            },
          }),
        ),
      ),
    ).rejects.toThrow('connection reset');
  });

  it('wraps Stripe verification failures as BadRequestException', async () => {
    stripeService.constructWebhookEvent.mockImplementation(() => {
      throw new Error('Invalid signature');
    });

    await expect(
      controller.handleWebhook(makeRequest(Buffer.from('{}')), 'sig_bad'),
    ).rejects.toThrow(
      new BadRequestException('Webhook error: Invalid signature'),
    );
  });
});
