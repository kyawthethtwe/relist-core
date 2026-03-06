import {
  BadRequestException,
  Controller,
  Headers,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import Stripe from 'stripe';
import { Public } from 'src/auth/decorators/public.decorator';
import { TransactionService } from '../transaction/transaction.service';
import { StripeService } from './stripe.service';

@Controller('stripe/webhook')
export class StripeWebhookController {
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
    try {
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw new BadRequestException('Missing raw body for webhook');
      }
      if (!signature) {
        throw new BadRequestException('Missing Stripe signature header');
      }

      const event = this.stripeService.constructWebhookEvent({
        payload: rawBody,
        signature,
      });

      switch (event.type) {
        case 'payment_intent.succeeded':
          await this.handlePaymentSucceeded(event.data.object);
          break;
        case 'payment_intent.payment_failed':
          await this.handlePaymentFailed(event.data.object);
          break;
        default:
          console.log(`Unhandled event type: ${event.type}`);
      }

      return { received: true };
    } catch (error: unknown) {
      throw new BadRequestException(
        `Webhook error: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  private async handlePaymentSucceeded(paymentIntent: Stripe.PaymentIntent) {
    const transactionId = paymentIntent.metadata.transactionId;
    if (transactionId) {
      await this.transactionService.confirmPaymentFromWebhook(
        transactionId,
        paymentIntent.id,
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async handlePaymentFailed(paymentIntent: Stripe.PaymentIntent) {
    // Handle failed payment logic
    console.log('Payment failed:', paymentIntent.id);
  }
}
