import { IsEnum, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { PaymentStatus } from '../entities/transaction.entity';

export class UpdateTransactionDto {
  @ApiProperty({
    description:
      'Payment status. Only REFUNDED can be set directly (admin refund); ' +
      'other values are managed by checkout/webhook/cancellation/expiry flows.',
    enum: PaymentStatus,
    required: false,
  })
  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;

  @ApiProperty({
    description: 'Cancellation reason',
    example: 'Customer requested cancellation',
    required: false,
  })
  @IsOptional()
  @IsString()
  cancellationReason?: string;
}
