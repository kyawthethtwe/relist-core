import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { DEMO_ROLES, type DemoRole } from '../demo-accounts';

export class DemoLoginDto {
  @ApiProperty({
    description: 'Which seeded demo account to sign in as',
    enum: DEMO_ROLES,
    example: 'buyer',
  })
  @IsIn(DEMO_ROLES)
  role: DemoRole;
}
