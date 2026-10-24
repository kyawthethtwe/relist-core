import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { User } from '../users/entities/user/user.entity';
import { Public } from './decorators/public.decorator';
import { ChangeEmailDto } from './dto/change-email.dto';
import { EmailTokenDto } from './dto/email-token.dto';
import { EmailVerificationService } from './email-verification.service';

interface RequestWithUser extends Request {
  user: User;
}

// Separate from AuthController so the session endpoints' dependencies stay
// as they were. Routes without @Public() need a signed-in user (the global
// JwtAuthGuard).
@ApiTags('Authentication')
@Controller('auth')
export class EmailVerificationController {
  constructor(private emailVerificationService: EmailVerificationService) {}

  // The token is 32 random bytes, but no need to allow guessing at rate
  @Throttle({ default: { limit: 10, ttl: 15 * 60_000 } })
  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify an email address from the emailed link' })
  @ApiResponse({ status: 200, description: 'Email address verified' })
  @ApiResponse({ status: 400, description: 'Invalid, used or expired link' })
  async verifyEmail(@Body() emailTokenDto: EmailTokenDto) {
    const { email } = await this.emailVerificationService.verifyEmail(
      emailTokenDto.token,
    );
    return { message: 'Email address verified', email };
  }

  // Every call sends an email
  @Throttle({ default: { limit: 3, ttl: 15 * 60_000 } })
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Send a new verification email' })
  @ApiResponse({ status: 200, description: 'Verification email sent' })
  @ApiResponse({ status: 400, description: 'Email already verified' })
  async resendVerification(@Req() req: RequestWithUser) {
    await this.emailVerificationService.resendVerification(req.user.id);
    return { message: 'Verification email sent' };
  }

  // Sends mail to an address the caller picks and reveals whether it already
  // has an account, so it is capped well below the API-wide limit
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  @Post('change-email')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Start an email change; the new address must confirm it',
  })
  @ApiResponse({ status: 200, description: 'Confirmation link sent' })
  @ApiResponse({
    status: 400,
    description: 'Wrong current password, or the address is already yours',
  })
  @ApiResponse({ status: 409, description: 'Email already in use' })
  async requestEmailChange(
    @Req() req: RequestWithUser,
    @Body() changeEmailDto: ChangeEmailDto,
  ) {
    const { pendingEmail } =
      await this.emailVerificationService.requestEmailChange(
        req.user.id,
        changeEmailDto.newEmail,
        changeEmailDto.currentPassword,
      );
    return {
      message: 'Check your new inbox for a link to confirm the change',
      pendingEmail,
    };
  }

  // Public: the link may be opened on a device that isn't signed in
  @Throttle({ default: { limit: 10, ttl: 15 * 60_000 } })
  @Public()
  @Post('confirm-email-change')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Apply an email change from the emailed link' })
  @ApiResponse({ status: 200, description: 'Email address updated' })
  @ApiResponse({ status: 400, description: 'Invalid, used or expired link' })
  @ApiResponse({
    status: 409,
    description: 'The new address was taken in the meantime',
  })
  async confirmEmailChange(@Body() emailTokenDto: EmailTokenDto) {
    const { email } = await this.emailVerificationService.confirmEmailChange(
      emailTokenDto.token,
    );
    return { message: 'Email address updated', email };
  }
}
