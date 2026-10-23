import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ChangeEmailDto {
  @ApiProperty({
    description: 'The address to move the account to',
    example: 'new.address@example.com',
  })
  @IsEmail()
  @MaxLength(254)
  newEmail: string;

  @ApiProperty({
    description: "The account's current password",
    example: 'SecurePassword123!',
  })
  @IsString()
  @IsNotEmpty()
  currentPassword: string;
}
