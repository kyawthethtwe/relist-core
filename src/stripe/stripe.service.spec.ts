import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { StripeService } from './stripe.service';

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    paymentIntents: {
      create: jest.fn(),
      retrieve: jest.fn(),
    },
    customers: {
      create: jest.fn(),
    },
    refunds: {
      create: jest.fn(),
    },
    webhooks: {
      constructEvent: jest.fn(),
    },
  })),
}));

describe('StripeService', () => {
  let service: StripeService;
  let configService: { get: jest.Mock };
  let stripeInstance: {
    paymentIntents: { create: jest.Mock; retrieve: jest.Mock };
    customers: { create: jest.Mock };
    refunds: { create: jest.Mock };
    webhooks: { constructEvent: jest.Mock };
  };

  beforeEach(async () => {
    configService = {
      get: jest.fn((key: string) => {
        if (key === 'STRIPE_SECRET_KEY') {
          return 'sk_test_123';
        }
        if (key === 'stripe.webhookSecret') {
          return 'whsec_123';
        }
        return undefined;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StripeService,
        {
          provide: ConfigService,
          useValue: configService,
        },
      ],
    }).compile();

    service = module.get<StripeService>(StripeService);
    const mockedStripeCtor = Stripe as unknown as jest.Mock;
    stripeInstance = mockedStripeCtor.mock.results[0]
      .value as typeof stripeInstance;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('constructs Stripe client with configured secret key', () => {
    const mockedStripeCtor = Stripe as unknown as jest.Mock;
    expect(mockedStripeCtor).toHaveBeenCalledWith('sk_test_123', {
      apiVersion: '2025-08-27.basil',
    });
    expect(service).toBeDefined();
  });

  it('throws when STRIPE_SECRET_KEY is missing', async () => {
    const moduleBuilder = Test.createTestingModule({
      providers: [
        StripeService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(() => undefined),
          },
        },
      ],
    });

    await expect(moduleBuilder.compile()).rejects.toThrow(
      'Stripe secret key is not defined in configuration',
    );
  });

  it('createPaymentIntent forwards payload and enables automatic payment methods', async () => {
    const paymentIntent = { id: 'pi_123' };
    stripeInstance.paymentIntents.create.mockResolvedValue(paymentIntent);

    const result = await service.createPaymentIntent({
      amount: 1500,
      customerId: 'cus_123',
      metadata: { transactionId: 'txn_1' },
      description: 'Order #1',
    });

    expect(stripeInstance.paymentIntents.create).toHaveBeenCalledWith({
      amount: 1500,
      currency: 'thb',
      customer: 'cus_123',
      metadata: { transactionId: 'txn_1' },
      description: 'Order #1',
      automatic_payment_methods: { enabled: true },
    });
    expect(result).toBe(paymentIntent);
  });

  it('retrievePaymentIntent forwards id', async () => {
    const paymentIntent = { id: 'pi_123' };
    stripeInstance.paymentIntents.retrieve.mockResolvedValue(paymentIntent);

    const result = await service.retrievePaymentIntent({
      paymentIntentId: 'pi_123',
    });

    expect(stripeInstance.paymentIntents.retrieve).toHaveBeenCalledWith(
      'pi_123',
    );
    expect(result).toBe(paymentIntent);
  });

  it('createCustomer forwards payload', async () => {
    const customer = { id: 'cus_123' };
    stripeInstance.customers.create.mockResolvedValue(customer);

    const result = await service.createCustomer({
      email: 'buyer@test.com',
      name: 'Buyer',
      phone: '+6600000',
      metadata: { userId: 'u_1' },
    });

    expect(stripeInstance.customers.create).toHaveBeenCalledWith({
      email: 'buyer@test.com',
      name: 'Buyer',
      phone: '+6600000',
      metadata: { userId: 'u_1' },
    });
    expect(result).toBe(customer);
  });

  it('createRefund maps paymentId to payment_intent', async () => {
    const refund = { id: 're_123' };
    stripeInstance.refunds.create.mockResolvedValue(refund);

    const result = await service.createRefund({
      paymentId: 'pi_123',
      amount: 500,
      reason: 'requested_by_customer',
    });

    expect(stripeInstance.refunds.create).toHaveBeenCalledWith({
      payment_intent: 'pi_123',
      amount: 500,
      reason: 'requested_by_customer',
    });
    expect(result).toBe(refund);
  });

  it('constructWebhookEvent forwards payload/signature and configured webhook secret', () => {
    const event = { id: 'evt_1' };
    const payload = Buffer.from('{"test":true}');
    stripeInstance.webhooks.constructEvent.mockReturnValue(event);

    const result = service.constructWebhookEvent({
      payload,
      signature: 'sig_123',
    });

    expect(stripeInstance.webhooks.constructEvent).toHaveBeenCalledWith(
      payload,
      'sig_123',
      'whsec_123',
    );
    expect(result).toBe(event);
  });

  it('constructWebhookEvent throws when webhook secret is missing', () => {
    configService.get.mockImplementation((key: string) => {
      if (key === 'STRIPE_SECRET_KEY') {
        return 'sk_test_123';
      }
      return undefined;
    });

    expect(() =>
      service.constructWebhookEvent({
        payload: Buffer.from('{"test":true}'),
        signature: 'sig_123',
      }),
    ).toThrow('Stripe webhook secret is not defined in configuration');
  });
});
