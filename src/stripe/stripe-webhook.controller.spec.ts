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
  let transactionService: { confirmPaymentFromWebhook: jest.Mock };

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
