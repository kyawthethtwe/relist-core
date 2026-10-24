import {
  BadRequestException,
  Controller,
  Headers,
  Logger,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import Stripe from 'stripe';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from 'src/auth/decorators/public.decorator';
import { TransactionService } from '../transaction/transaction.service';
import { StripeService } from './stripe.service';

// Never rate limited: Stripe bursts redeliveries after an outage, and a
// throttled webhook is a dropped payment event. The signature check is what
// protects this endpoint from abuse.
@SkipThrottle()
@Controller('stripe/webhook')
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(
    private stripeService: StripeService,
    private transactionService: TransactionService,
  ) {}

  @Public()
  @Post()
  async handleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    const event = this.verifyEvent(req, signature);

    // Handler failures are deliberately NOT converted to 4xx. A 4xx tells
    // Stripe the event is permanently unacceptable and it keeps redelivering
    // anyway; anything that reaches here is either transient (worth a retry
    // as 5xx) or already resolved inside the service. Only signature and
    // payload problems above are genuinely the caller's fault.
    switch (event.type) {
      case 'payment_intent.succeeded':
        await this.handlePaymentSucceeded(event.data.object);
        break;
      case 'payment_intent.payment_failed':
        await this.handlePaymentFailed(event.data.object);
        break;
      case 'payment_intent.canceled':
        this.handlePaymentCanceled(event.data.object);
        break;
      case 'charge.refunded':
        await this.handleChargeRefunded(event.data.object);
        break;
      case 'charge.dispute.created':
        await this.handleDisputeCreated(event.data.object);
        break;
      default:
        this.logger.log(`Unhandled event type: ${event.type}`);
    }

    return { received: true };
  }

  private verifyEvent(
    req: RawBodyRequest<Request>,
    signature: string,
  ): Stripe.Event {
    try {
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw new BadRequestException('Missing raw body for webhook');
      }
      if (!signature) {
        throw new BadRequestException('Missing Stripe signature header');
      }

      return this.stripeService.constructWebhookEvent({
        payload: rawBody,
        signature,
      });
    } catch (error: unknown) {
      throw new BadRequestException(
        `Webhook error: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  private async handlePaymentSucceeded(paymentIntent: Stripe.PaymentIntent) {
    const transactionId = paymentIntent.metadata.transactionId;
    if (!transactionId) {
      // Nothing to reconcile against — surface it rather than dropping a
      // successful charge silently.
      this.logger.error(
        `payment_intent.succeeded ${paymentIntent.id} has no transactionId metadata`,
      );
      return;
    }

    await this.transactionService.confirmPaymentFromWebhook(
      transactionId,
      paymentIntent.id,
    );
  }

  // Refunds made in the Stripe dashboard reach the order only through here
  private async handleChargeRefunded(charge: Stripe.Charge) {
    const paymentIntentId = StripeWebhookController.idOf(charge.payment_intent);
    if (!paymentIntentId) {
      this.logger.warn(
        `charge.refunded ${charge.id} is not tied to a payment intent`,
      );
      return;
    }

    await this.transactionService.reconcileChargeRefund({
      chargeId: charge.id,
      paymentIntentId,
      amountRefunded: charge.amount_refunded,
      fullyRefunded: charge.refunded,
    });
  }

  private async handleDisputeCreated(dispute: Stripe.Dispute) {
    const paymentIntentId = StripeWebhookController.idOf(
      dispute.payment_intent,
    );
    if (!paymentIntentId) {
      this.logger.error(
        `Payment dispute ${dispute.id} on charge ${StripeWebhookController.idOf(dispute.charge)} is not tied to a payment intent; review it in Stripe`,
      );
      return;
    }

    await this.transactionService.recordDispute({
      disputeId: dispute.id,
      chargeId: StripeWebhookController.idOf(dispute.charge) ?? '',
      paymentIntentId,
      amount: dispute.amount,
      reason: dispute.reason,
      status: dispute.status,
      created: dispute.created,
    });
  }

  // Our own cancellations (expiry, buyer cancel, a replaced intent) land
  // here too; nothing to change, the order already moved on
  private handlePaymentCanceled(paymentIntent: Stripe.PaymentIntent) {
    this.logger.log(
      `Payment intent ${paymentIntent.id} was canceled` +
        (paymentIntent.metadata.transactionId
          ? ` (transaction ${paymentIntent.metadata.transactionId})`
          : '') +
        (paymentIntent.cancellation_reason
          ? `: ${paymentIntent.cancellation_reason}`
          : ''),
    );
  }

  // Webhook payloads carry ids, but the types allow expanded objects
  private static idOf(ref: string | { id: string } | null): string | null {
    if (!ref) return null;
    return typeof ref === 'string' ? ref : ref.id;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async handlePaymentFailed(paymentIntent: Stripe.PaymentIntent) {
    // The transaction stays PENDING so the buyer can retry with another
    // method; expirePendingTransactions releases the stock if they don't.
    this.logger.warn(
      `Payment failed for intent ${paymentIntent.id}` +
        (paymentIntent.metadata.transactionId
          ? ` (transaction ${paymentIntent.metadata.transactionId})`
          : ''),
    );
  }
}
