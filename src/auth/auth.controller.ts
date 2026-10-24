import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Res,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Request, Response, CookieOptions } from 'express';
import { User } from '../users/entities/user/user.entity';
import { UsersService } from '../users/users.service';
import { AuthService } from './auth.service';
import { Public } from './decorators/public.decorator';
import { DemoLoginDto } from './dto/demo-login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { LocalAuthGuard } from './guards/local-auth.guard';
import { resolveTokenLifetimes, TokenLifetimes } from './token-lifetimes';

interface RequestWithUser extends Request {
  user: User;
}

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  // Same parser and defaults as AuthService, so each cookie lives exactly as
  // long as the refresh token it travels with
  private readonly tokenLifetimes: TokenLifetimes;

  constructor(
    private authService: AuthService,
    private configService: ConfigService,
    private usersService: UsersService,
  ) {
    this.tokenLifetimes = resolveTokenLifetimes(this.configService);
  }

  // The per-email lockout in AuthService caps guesses against one account;
  // this caps how fast one source can work through many accounts.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @UseGuards(LocalAuthGuard)
  @Post('login')
  @ApiOperation({ summary: 'User login' })
  @ApiResponse({ status: 200, description: 'Login successful' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  async login(
    @Req() req: RequestWithUser,
    @Body() loginDto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    // loginDto is used for Swagger documentation
    // Actual validation happens in LocalAuthGuard/LocalStrategy
    const result = await this.authService.login(req.user);
    this.setAuthCookies(res, result.access_token, result.refresh_token);
    return { user: result.user };
  }

  // One-click sign-in as a seeded demo account (see AuthService.demoLogin);
  // 404 unless DEMO_LOGIN_ENABLED=true
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Public()
  @Post('demo-login')
  @ApiOperation({ summary: 'Sign in as a seeded demo account' })
  @ApiResponse({ status: 201, description: 'Login successful' })
  @ApiResponse({
    status: 404,
    description: 'Demo sign-in is off, or the account was not seeded',
  })
  async demoLogin(
    @Body() demoLoginDto: DemoLoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.demoLogin(demoLoginDto.role);
    this.setAuthCookies(res, result.access_token, result.refresh_token);
    return { user: result.user };
  }

  // Each registration sends an email, so this is a spam amplifier. No
  // session: the account is pending until the emailed link is opened.
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  @Public()
  @Post('register')
  @ApiOperation({
    summary: 'Start a signup; the emailed link completes the account',
  })
  @ApiResponse({ status: 201, description: 'Link sent; nobody is signed in' })
  @ApiResponse({ status: 409, description: 'A verified account has the email' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  async register(@Body() registerDto: RegisterDto) {
    const { email } = await this.authService.register(
      registerDto.email,
      registerDto.password,
      registerDto.name,
    );
    return {
      message: 'Check your email to finish creating your account',
      email,
    };
  }

  @Public()
  @Post('refresh')
  @ApiOperation({ summary: 'Refresh access token' })
  @ApiResponse({ status: 200, description: 'Token refreshed successfully' })
  @ApiResponse({ status: 401, description: 'Invalid refresh token' })
  async refreshToken(
    @Req() req: Request,
    @Body() refreshTokenDto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken =
      refreshTokenDto.refresh_token ||
      this.getCookieFromHeader(req, 'refresh_token');

    if (!refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    const result = await this.authService.refreshToken(refreshToken);
    // Refresh tokens rotate, so both cookies must be replaced — writing only
    // the access token would leave the browser holding a retired refresh
    // token and log the user out at the next refresh.
    this.setAuthCookies(res, result.access_token, result.refresh_token);
    return { message: 'Token refreshed' };
  }

  // Public on purpose. Behind the JWT guard, logging out after the 15-minute
  // access token expired got a 401 before this ran: the cookies stayed set
  // and the 7-day refresh token stayed live, so the next person on that
  // browser was signed straight back in. The refresh token names the session
  // to end, and the cookies are cleared either way.
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'User logout' })
  @ApiResponse({ status: 200, description: 'Logout successful' })
  async logout(
    @Req() req: Request,
    @Body() refreshTokenDto: RefreshTokenDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken =
      refreshTokenDto.refresh_token ||
      this.getCookieFromHeader(req, 'refresh_token');

    this.clearAuthCookies(res);
    return this.authService.logout(refreshToken);
  }

  @UseGuards(JwtAuthGuard)
  @Get('profile')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Get user profile' })
  @ApiResponse({
    status: 200,
    description: 'User profile retrieved successfully',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  getProfile(@Req() req: RequestWithUser) {
    return this.usersService.getMe(req.user.id);
  }

  // Emails any address supplied, so an open loop here spams third parties
  // and burns email quota
  @Throttle({ default: { limit: 3, ttl: 15 * 60_000 } })
  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request password reset' })
  @ApiResponse({ status: 200, description: 'Password reset email sent' })
  async requestPasswordReset(@Body() forgotPasswordDto: ForgotPasswordDto) {
    await this.authService.requestPasswordReset(forgotPasswordDto.email);
    return {
      message:
        'If an account exists with this email, a password reset link will be sent.',
    };
  }

  // The reset token is 32 random bytes, but no need to allow guessing at rate
  @Throttle({ default: { limit: 10, ttl: 15 * 60_000 } })
  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password' })
  @ApiResponse({ status: 200, description: 'Password reset successful' })
  @ApiResponse({ status: 400, description: 'Invalid reset token' })
  async resetPassword(@Body() resetPasswordDto: ResetPasswordDto) {
    await this.authService.resetPassword(
      resetPasswordDto.email,
      resetPasswordDto.token,
      resetPasswordDto.newPassword,
    );
    return { message: 'Password has been reset successfully' };
  }

  private setAuthCookies(
    res: Response,
    accessToken: string,
    refreshToken: string,
  ): void {
    this.setAccessTokenCookie(res, accessToken);
    this.setRefreshTokenCookie(res, refreshToken);
  }

  private setAccessTokenCookie(res: Response, token: string): void {
    // The cookie deliberately outlives the 15-minute JWT inside it. The API
    // rejects an expired token either way, but the frontend's /admin gate
    // (revibe-app/src/proxy.ts) reads the role claim from this cookie, and a
    // cookie that vanished with its token would bounce an admin who had
    // merely been idle.
    res.cookie(
      'access_token',
      token,
      this.getCookieOptions(this.tokenLifetimes.refreshTokenMs),
    );
  }

  private setRefreshTokenCookie(res: Response, token: string): void {
    res.cookie(
      'refresh_token',
      token,
      this.getCookieOptions(this.tokenLifetimes.refreshTokenMs),
    );
  }

  private clearAuthCookies(res: Response): void {
    res.clearCookie('access_token', this.getCookieOptions(0));
    res.clearCookie('refresh_token', this.getCookieOptions(0));
  }

  private getCookieOptions(maxAge: number): CookieOptions {
    // The frontend proxies the API under its own origin (revibe-app
    // next.config.ts rewrites /api/*), so these cookies are first-party and
    // Lax works everywhere. Lax is also the CSRF defence: browsers leave the
    // cookies off cross-site form posts. SameSite=None was only needed while
    // the browser called the API host directly. Locally (http) Secure cookies
    // would be dropped, so Secure is production-only.
    const isProduction = this.configService.get('NODE_ENV') === 'production';
    return {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      path: '/',
      maxAge,
    };
  }

  private getCookieFromHeader(req: Request, cookieName: string): string | null {
    const rawCookie = req.headers.cookie;
    if (!rawCookie) return null;

    const cookies = rawCookie.split(';');
    for (const cookie of cookies) {
      const [name, ...valueParts] = cookie.trim().split('=');
      if (name === cookieName) {
        return decodeURIComponent(valueParts.join('='));
      }
    }

    return null;
  }
}
