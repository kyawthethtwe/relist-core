import {
  IsEnum,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';

export class CreatePaymentIntentDto {
  @IsNumber()
  @Min(1)
  amount: number;

  @IsString()
  @IsOptional()
  currency?: string;

  @IsString()
  @IsOptional()
  customerId?: string;

  @IsObject()
  @IsOptional()
  metadata?: Record<string, string>;

  @IsString()
  @IsOptional()
  description?: string;

  // Sent as Stripe's Idempotency-Key, so a retried request returns the
  // intent the first one created instead of a second live intent
  @IsString()
  idempotencyKey: string;
}

export class CreateCustomerDto {
  @IsString()
  email: string;

  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsObject()
  @IsOptional()
  metadata?: Record<string, string>;
}

export class CreateRefundDto {
  @IsString()
  paymentId: string;

  @IsNumber()
  @IsOptional()
  @Min(1)
  amount?: number;

  @IsString()
  @IsOptional()
  @IsEnum(['duplicate', 'fraudulent', 'requested_by_customer'])
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';

  @IsObject()
  @IsOptional()
  metadata?: Record<string, string>;

  // Sent as Stripe's Idempotency-Key: a retried refund request returns the
  // first one's result instead of moving the money twice
  @IsString()
  idempotencyKey: string;
}

export class RetrievePaymentIntentDto {
  @IsString()
  paymentIntentId: string;
}

export class ConstructWebhookEventDto {
  payload: string | Buffer;

  @IsString()
  signature: string;
}
