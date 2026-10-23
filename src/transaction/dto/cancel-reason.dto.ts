import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// Body of the cancel and refund routes. The reason is stored on the order
// and sent to Stripe as refund metadata, so it is bounded.
export class CancelReasonDto {
  @ApiProperty({
    description: 'Why the order or item is being cancelled or refunded',
    example: 'Changed my mind',
    required: false,
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
