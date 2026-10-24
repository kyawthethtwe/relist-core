import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Cache } from 'cache-manager';
import { randomBytes, randomUUID } from 'crypto';
import { getPrimaryAppUrl } from 'src/common/utils/app-url';
import { EmailService } from 'src/email/email.service';
import { User } from 'src/users/entities/user/user.entity';
import { UsersService } from 'src/users/users.service';
import { DEMO_ACCOUNTS, DemoRole } from './demo-accounts';
import { EmailVerificationService } from './email-verification.service';
import {
  AccessTokenPayload,
  RefreshTokenPayload,
} from './interfaces/jwt-payload.interface';
import {
  resolveTokenLifetimes,
  TokenLifetimes,
  toJwtExpiresIn,
} from './token-lifetimes';
@Injectable()
export class AuthService {
  private readonly MAX_LOGIN_ATTEMPTS = 5;
  // cache-manager v6 TTLs are in milliseconds
  private readonly LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000; // 15 minutes
  private readonly PASSWORD_RESET_EXPIRY = 60 * 60 * 1000; // 1 hour
  // How long a just-rotated refresh token stays acceptable, so concurrent
  // refreshes from two tabs are not mistaken for a replay attack
  private readonly REFRESH_ROTATION_GRACE = 30 * 1000; // 30 seconds
  private readonly tokenLifetimes: TokenLifetimes;

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private emailService: EmailService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private emailVerificationService: EmailVerificationService,
  ) {
    // @nestjs/jwt quietly signs with JWT_SECRET when the refresh secret is
    // unset, and one key for both token kinds leaves only the tokenType claim
    // keeping a refresh token from passing as an access token
    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    if (!refreshSecret) {
      throw new Error('JWT_REFRESH_SECRET is not defined in the configuration');
    }
    if (refreshSecret === this.configService.get<string>('JWT_SECRET')) {
      throw new Error('JWT_REFRESH_SECRET must be different from JWT_SECRET');
    }

    // Parsed once, here, so an unusable JWT_EXPIRES_IN or
    // REFRESH_TOKEN_EXPIRES_IN stops the boot rather than failing every login
    this.tokenLifetimes = resolveTokenLifetimes(this.configService);
  }

  async validateUser(
    email: string,
    pass: string,
  ): Promise<Omit<User, 'password'> | null> {
    const loginAttempts = await this.getLoginAttempts(email);
    if (loginAttempts >= this.MAX_LOGIN_ATTEMPTS) {
      throw new UnauthorizedException(
        'Too many login attempts. Please try again later.',
      );
    }

    const user = await this.usersService.findByEmailWithPassword(email);
    const passwordMatches =
      !!user?.password && (await bcrypt.compare(pass, user.password));
    // A pending signup (email never verified) isn't an account yet: it fails
    // exactly like an unknown address, so sign-in reveals nothing about it
    if (passwordMatches && user?.emailVerifiedAt) {
      await this.resetLoginAttempts(email);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { password, ...result } = user;
      return result;
    }

    await this.incrementLoginAttempts(email);
    return null;
  }

  async login(user: User) {
    // Every login starts its own session with its own refresh-token chain.
    // With a single chain per user, a second device's login retired the first
    // device's token, and that device's next refresh then looked like a replay
    // and revoked both.
    const sessionId = randomUUID();
    const [accessToken, refreshToken] = await Promise.all([
      this.generateAccessToken(user),
      this.generateRefreshToken(user, sessionId, Date.now()),
    ]);

    await this.cacheManager.set(
      this.refreshTokenKey(user.id, sessionId),
      refreshToken,
      this.tokenLifetimes.refreshTokenMs,
    );

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        address: user.address,
        emailVerifiedAt: user.emailVerifiedAt ?? null,
      },
    };
  }

  // Signs in as a seeded demo account without its password, so portfolio
  // visitors can try every role in one click. Off unless
  // DEMO_LOGIN_ENABLED=true, and then it reads as a missing route: anyone
  // can act as these accounts, admin included, so it belongs only on a
  // deployment whose data is disposable (Stripe in test mode).
  async demoLogin(role: DemoRole) {
    if (this.configService.get<string>('DEMO_LOGIN_ENABLED') !== 'true') {
      throw new NotFoundException('Cannot POST /auth/demo-login');
    }
    const user = await this.usersService.findByEmail(DEMO_ACCOUNTS[role]);
    if (!user) {
      throw new NotFoundException(
        `The demo ${role} account does not exist; run the seed`,
      );
    }
    return this.login(user);
  }

  // Refresh tokens are single-use: each call retires the presented token and
  // issues the next one in the same session. A token that verifies but is no
  // longer live has either leaked or been replayed, which ends its session.
  async refreshToken(refreshToken: string) {
    const payload = await this.verifyRefreshToken(refreshToken);
    if (!payload) {
      // Never echo the underlying JWT error back to the caller
      throw new UnauthorizedException('Invalid refresh token');
    }
    const { sub: userId, sessionId } = payload;

    const storedToken = await this.cacheManager.get<string>(
      this.refreshTokenKey(userId, sessionId),
    );
    if (
      !storedToken ||
      (await this.isSessionRevoked(userId, payload.sessionStartedAt))
    ) {
      // Logged out, expired, revoked after a replay, or started before a
      // password reset
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (storedToken !== refreshToken) {
      // The token is genuine but not the live one. The common cause is
      // harmless: two tabs share one cookie, so both can refresh before
      // either sees the new token. Honour anything inside the grace window
      // by handing back the live token instead of rotating again.
      const recentlyRotated = await this.cacheManager.get<string>(
        this.previousRefreshTokenKey(userId, sessionId),
      );
      if (recentlyRotated && recentlyRotated === refreshToken) {
        return {
          access_token: await this.generateAccessToken(user),
          refresh_token: storedToken,
        };
      }

      // Outside the window this is a replay of a long-retired token: either
      // it leaked, or an attacker rotated ahead of the real user. There is no
      // way to tell which party is legitimate, so end the session and make
      // both re-authenticate. The user's other sessions never shared this
      // token chain, so they are left alone.
      await this.revokeSession(userId, sessionId);
      throw new UnauthorizedException(
        'Refresh token reuse detected; this session has been revoked',
      );
    }

    const newRefreshToken = await this.generateRefreshToken(
      user,
      sessionId,
      payload.sessionStartedAt,
    );
    await this.cacheManager.set(
      this.previousRefreshTokenKey(userId, sessionId),
      refreshToken,
      this.REFRESH_ROTATION_GRACE,
    );
    await this.cacheManager.set(
      this.refreshTokenKey(userId, sessionId),
      newRefreshToken,
      this.tokenLifetimes.refreshTokenMs,
    );

    return {
      access_token: await this.generateAccessToken(user),
      refresh_token: newRefreshToken,
    };
  }

  // Signup ends at "check your inbox": the account is pending until its
  // emailed link is opened, so there is no session yet. Signing up again with
  // a pending address replaces it and sends a new link; that is also how a
  // lost or expired link is replaced.
  async register(email: string, password: string, name: string) {
    // Password strength validation
    if (!this.isPasswordStrong(password)) {
      throw new BadRequestException(
        'Password must be at least 8 characters long and contain uppercase, lowercase, numbers, and special characters',
      );
    }

    const user = await this.usersService.createPendingAccount(
      email,
      password,
      name,
    );

    // Awaited: without the email the signup can't be completed, so the
    // person has to hear that it failed and try again
    await this.emailVerificationService.sendVerificationEmail(user);

    return { email: user.email };
  }

  // The session is found through the refresh token, not the access token, so
  // logging out still works after the 15-minute access token has expired. A
  // token that no longer verifies has no live session left to end.
  async logout(refreshToken?: string | null) {
    const payload = refreshToken
      ? await this.verifyRefreshToken(refreshToken)
      : null;
    if (payload) {
      await this.revokeSession(payload.sub, payload.sessionId);
    }
    return { message: 'Successfully logged out' };
  }

  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.usersService.findByEmail(email);
    // A pending signup counts as no account: a reset would otherwise be a
    // way round the verification link. Either way the caller sees the same.
    if (!user?.emailVerifiedAt) {
      return;
    }

    const resetToken = randomBytes(32).toString('hex');
    const hashedToken = await bcrypt.hash(resetToken, 10);

    await this.cacheManager.set(
      `password_reset:${email}`,
      hashedToken,
      this.PASSWORD_RESET_EXPIRY,
    );

    const appUrl = this.getPrimaryAppUrl();
    const resetUrl = appUrl
      ? `${appUrl}/auth/reset-password?token=${encodeURIComponent(resetToken)}&email=${encodeURIComponent(email)}`
      : null;

    await this.emailService
      .sendEmail({
        to: email,
        subject: 'Reset your Relist password',
        html: `
          <h1>Password Reset Request</h1>
          <p>We received a request to reset your password.</p>
          ${
            resetUrl
              ? `<p><a href="${resetUrl}">Click here to reset your password</a></p>`
              : `<p>Use this token to reset your password: <strong>${resetToken}</strong></p>`
          }
          <p>This link/token expires in 1 hour.</p>
          <p>If you did not request this, you can safely ignore this email.</p>
        `,
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : JSON.stringify(error ?? {});
        console.error('Failed to send password reset email:', message);
      });
  }

  async resetPassword(
    email: string,
    token: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const storedToken = await this.cacheManager.get(`password_reset:${email}`);
    if (!storedToken) {
      throw new BadRequestException('Password reset token has expired');
    }

    const isValidToken = await bcrypt.compare(token, storedToken as string);
    if (!isValidToken) {
      throw new BadRequestException('Invalid password reset token');
    }

    if (!this.isPasswordStrong(newPassword)) {
      throw new BadRequestException(
        'Password must be at least 8 characters long and contain uppercase, lowercase, numbers, and special characters',
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await this.usersService.updatePassword(user.id, hashedPassword);
    await this.cacheManager.del(`password_reset:${email}`);

    // A reset is how someone recovers a compromised account, so every
    // existing session has to die with the old password. Without this the
    // attacker's refresh token stays valid for its full lifetime and keeps
    // minting access tokens, while the victim is told the reset succeeded.
    await this.revokeAllSessions(user.id);
    // The email-change notice tells an owner who didn't ask for the change
    // to reset their password, so the reset has to stop it: otherwise whoever
    // asked could still confirm from the new inbox.
    await this.usersService.clearPendingEmailChange(user.id);
  }

  async validateToken(token: string): Promise<boolean> {
    try {
      await this.jwtService.verifyAsync(token, {
        secret: this.configService.get('JWT_SECRET'),
      });
      return true;
    } catch {
      return false;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async generateAccessToken(user: User): Promise<string> {
    //attach user to the jwt payload
    const payload: AccessTokenPayload = {
      email: user.email,
      sub: user.id,
      role: user.role,
      name: user.name,
      tokenType: 'access',
      iat: Math.floor(Date.now() / 1000),
    };
    return this.jwtService.sign(payload, {
      secret: this.configService.get('JWT_SECRET'),
      expiresIn: toJwtExpiresIn(this.tokenLifetimes.accessTokenMs),
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async generateRefreshToken(
    user: User,
    sessionId: string,
    sessionStartedAt: number,
  ): Promise<string> {
    const payload: RefreshTokenPayload = {
      email: user.email,
      sub: user.id,
      tokenType: 'refresh',
      sessionId,
      sessionStartedAt,
      // Keeps every rotation a distinct token, even within the same second
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    };
    return this.jwtService.sign(payload, {
      secret: this.configService.get('JWT_REFRESH_SECRET'),
      expiresIn: toJwtExpiresIn(this.tokenLifetimes.refreshTokenMs),
    });
  }

  // Resolves to null for anything that is not a usable refresh token: a bad
  // signature, an expired token, an access token, or a token issued before
  // sessions existed
  private async verifyRefreshToken(
    token: string,
  ): Promise<RefreshTokenPayload | null> {
    try {
      const payload = await this.jwtService.verifyAsync<RefreshTokenPayload>(
        token,
        {
          secret: this.configService.get('JWT_REFRESH_SECRET'),
        },
      );
      const isRefreshToken =
        payload.tokenType === 'refresh' &&
        typeof payload.sessionId === 'string' &&
        typeof payload.sessionStartedAt === 'number';
      return isRefreshToken ? payload : null;
    } catch {
      return null;
    }
  }

  private refreshTokenKey(userId: string, sessionId: string): string {
    return `refresh_token:${userId}:${sessionId}`;
  }

  private previousRefreshTokenKey(userId: string, sessionId: string): string {
    return `refresh_token_prev:${userId}:${sessionId}`;
  }

  private sessionsRevokedAtKey(userId: string): string {
    return `sessions_revoked_at:${userId}`;
  }

  // Ends one session: its live token and any token still inside the rotation
  // grace window
  private async revokeSession(
    userId: string,
    sessionId: string,
  ): Promise<void> {
    await Promise.all([
      this.cacheManager.del(this.refreshTokenKey(userId, sessionId)),
      this.cacheManager.del(this.previousRefreshTokenKey(userId, sessionId)),
    ]);
  }

  // Ends every session a user has. Each session has its own cache keys and
  // the cache cannot list them, so record the moment of revocation instead:
  // any session that started at or before it is refused at its next refresh.
  private async revokeAllSessions(userId: string): Promise<void> {
    await this.cacheManager.set(
      this.sessionsRevokedAtKey(userId),
      Date.now(),
      // Must outlast every refresh token issued before it, including one
      // minted by a refresh racing this call. After that it guards nothing.
      2 * this.tokenLifetimes.refreshTokenMs,
    );
  }

  private async isSessionRevoked(
    userId: string,
    sessionStartedAt: number,
  ): Promise<boolean> {
    const revokedAt = await this.cacheManager.get<number>(
      this.sessionsRevokedAtKey(userId),
    );
    return !!revokedAt && sessionStartedAt <= revokedAt;
  }

  private async getLoginAttempts(email: string): Promise<number> {
    const attempts = await this.cacheManager.get(`login_attempts:${email}`);
    return attempts ? Number(attempts) : 0;
  }

  private async incrementLoginAttempts(email: string): Promise<void> {
    const attempts = await this.getLoginAttempts(email);
    await this.cacheManager.set(
      `login_attempts:${email}`,
      attempts + 1,
      this.LOGIN_ATTEMPT_WINDOW,
    );
  }

  private async resetLoginAttempts(email: string): Promise<void> {
    await this.cacheManager.del(`login_attempts:${email}`);
  }

  private isPasswordStrong(password: string): boolean {
    const minLength = 8;
    const hasUpperCase = /[A-Z]/.test(password);
    const hasLowerCase = /[a-z]/.test(password);
    const hasNumbers = /\d/.test(password);
    const hasSpecialChar = /[!@#$%^&*(),.?":{}|<>]/.test(password);

    return (
      password.length >= minLength &&
      hasUpperCase &&
      hasLowerCase &&
      hasNumbers &&
      hasSpecialChar
    );
  }

  private getPrimaryAppUrl(): string | null {
    return getPrimaryAppUrl(this.configService.get<string>('APP_URL'));
  }
}
