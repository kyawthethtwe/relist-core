import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

// The token from an emailed link (verify-email, confirm-email-change)
export class EmailTokenDto {
  @ApiProperty({
    description: 'Token from the link in the email',
    example: '3f9c0a…',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token: string;
}
