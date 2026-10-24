import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import {
  ConstructWebhookEventDto,
  CreateCustomerDto,
  CreatePaymentIntentDto,
  CreateRefundDto,
  RetrievePaymentIntentDto,
} from './dto/create-stripe.dto';

@Injectable()
export class StripeService {
  private readonly stripe: Stripe;
  constructor(private configService: ConfigService) {
    const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
    if (!secretKey) {
      throw new Error('Stripe secret key is not defined in configuration');
    }
    this.stripe = new Stripe(secretKey, {
      apiVersion: '2025-08-27.basil',
    });
  }

  async createPaymentIntent(
    createPaymentIntentDto: CreatePaymentIntentDto,
  ): Promise<Stripe.PaymentIntent> {
    const {
      amount,
      currency = 'thb',
      customerId,
      metadata = {},
      description,
      idempotencyKey,
    } = createPaymentIntentDto;
    return await this.stripe.paymentIntents.create(
      {
        amount,
        currency,
        customer: customerId,
        metadata,
        description,
        automatic_payment_methods: { enabled: true },
      },
      { idempotencyKey },
    );
  }

  async retrievePaymentIntent(
    retrievePaymentIntentDto: RetrievePaymentIntentDto,
  ): Promise<Stripe.PaymentIntent> {
    const { paymentIntentId } = retrievePaymentIntentDto;
    return await this.stripe.paymentIntents.retrieve(paymentIntentId);
  }

  async createCustomer(
    createCustomerDto: CreateCustomerDto,
  ): Promise<Stripe.Customer> {
    return await this.stripe.customers.create(createCustomerDto);
  }

  // "No such customer" on a call that references a saved customer id: the id
  // was issued under another Stripe account (STRIPE_SECRET_KEY changed, e.g.
  // a new sandbox) or the customer was deleted in the dashboard
  static isMissingCustomerError(error: unknown): boolean {
    return (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === 'resource_missing' &&
      error.param === 'customer'
    );
  }

  // Cancel a payment intent (e.g. when its transaction expires) so the
  // buyer can no longer pay for an order that no longer exists. Cancelling
  // is the same operation whichever flow asks, so the key is the intent's.
  async cancelPaymentIntent(
    paymentIntentId: string,
  ): Promise<Stripe.PaymentIntent> {
    return await this.stripe.paymentIntents.cancel(
      paymentIntentId,
      {},
      { idempotencyKey: `cancel-${paymentIntentId}` },
    );
  }

  async createRefund(createRefundDto: CreateRefundDto): Promise<Stripe.Refund> {
    const { paymentId, amount, reason, metadata, idempotencyKey } =
      createRefundDto;
    return await this.stripe.refunds.create(
      {
        payment_intent: paymentId,
        amount,
        reason,
        metadata,
      },
      { idempotencyKey },
    );
  }

  // Stripe answered and turned the request down, so nothing was applied.
  // A dropped connection, a 5xx or an unrecognised error leaves the outcome
  // unknown: the request may have gone through on Stripe's side.
  static isRequestRejected(error: unknown): boolean {
    return (
      error instanceof Stripe.errors.StripeCardError ||
      error instanceof Stripe.errors.StripeInvalidRequestError ||
      error instanceof Stripe.errors.StripeAuthenticationError ||
      error instanceof Stripe.errors.StripePermissionError ||
      error instanceof Stripe.errors.StripeRateLimitError ||
      error instanceof Stripe.errors.StripeIdempotencyError
    );
  }

  constructWebhookEvent(
    constructWebhookEventDto: ConstructWebhookEventDto,
  ): Stripe.Event {
    const { payload, signature } = constructWebhookEventDto;
    const webhookSecret = this.configService.get<string>(
      'stripe.webhookSecret',
    );
    if (!webhookSecret) {
      throw new Error('Stripe webhook secret is not defined in configuration');
    }
    return this.stripe.webhooks.constructEvent(
      payload,
      signature,
      webhookSecret,
    );
  }
}
