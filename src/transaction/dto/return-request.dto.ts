import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

// A whitespace-only reason would pass @IsNotEmpty
const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

// Body of the buyer's return request. The reason is stored on the item and
// shown to the seller, so it is required and bounded.
export class ReturnRequestDto {
  @ApiProperty({
    description: 'Why the buyer is sending the item back',
    example: 'Not as described',
    maxLength: 500,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}
