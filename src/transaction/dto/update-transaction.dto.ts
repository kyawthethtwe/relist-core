import { IsEnum, IsOptional, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { TransactionStatus } from '../entities/transaction.entity';

export class UpdateTransactionDto {
  @ApiProperty({
    description: 'Transaction status',
    enum: TransactionStatus,
    required: false,
  })
  @IsOptional()
  @IsEnum(TransactionStatus)
  status?: TransactionStatus;

  @ApiProperty({
    description: 'Cancellation reason',
    example: 'Customer requested cancellation',
    required: false,
  })
  @IsOptional()
  @IsString()
  cancellationReason?: string;
}
