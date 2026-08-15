import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Cache } from 'cache-manager';
import { randomBytes } from 'crypto';
import { EmailService } from 'src/email/email.service';
import { User } from 'src/users/entities/user/user.entity';
import { UsersService } from 'src/users/users.service';
import { RefreshTokenPayload } from './interfaces/jwt-payload.interface';
@Injectable()
export class AuthService {
  private readonly MAX_LOGIN_ATTEMPTS = 5;
  // cache-manager v6 TTLs are in milliseconds
  private readonly LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000; // 15 minutes
  private readonly PASSWORD_RESET_EXPIRY = 60 * 60 * 1000; // 1 hour
  private readonly DEFAULT_REFRESH_TOKEN_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days
  // How long a just-rotated refresh token stays acceptable, so concurrent
  // refreshes from two tabs are not mistaken for a replay attack
  private readonly REFRESH_ROTATION_GRACE = 30 * 1000; // 30 seconds

  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private emailService: EmailService,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
  ) {}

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
    if (user?.password && (await bcrypt.compare(pass, user.password))) {
      await this.resetLoginAttempts(email);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { password, ...result } = user;
      return result;
    }

    await this.incrementLoginAttempts(email);
    return null;
  }

  async login(user: User) {
    const [accessToken, refreshToken] = await Promise.all([
      this.generateAccessToken(user),
      this.generateRefreshToken(user),
    ]);

    // A fresh login supersedes any previous session, including a token still
    // inside the rotation grace window
    await this.cacheManager.del(this.previousRefreshTokenKey(user.id));
    await this.cacheManager.set(
      this.refreshTokenKey(user.id),
      refreshToken,
      this.getRefreshTokenTtlMs(),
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
      },
    };
  }

  // Refresh tokens are single-use: each call retires the presented token and
  // issues a new one. A token that verifies but is no longer live has either
  // leaked or been replayed, which revokes the whole chain.
  async refreshToken(refreshToken: string) {
    let payload: RefreshTokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<RefreshTokenPayload>(
        refreshToken,
        {
          secret: this.configService.get('JWT_REFRESH_SECRET'),
        },
      );
    } catch {
      // Never echo the underlying JWT error back to the caller
      throw new UnauthorizedException('Invalid refresh token');
    }

    const storedToken = await this.cacheManager.get<string>(
      this.refreshTokenKey(payload.sub),
    );
    if (!storedToken) {
      // Logged out, password reset, or the chain was already revoked
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    if (storedToken !== refreshToken) {
      // The token is genuine but not the live one. The common cause is
      // harmless: two tabs share one cookie, so both can refresh before
      // either sees the new token. Honour anything inside the grace window
      // by handing back the live token instead of rotating again.
      const recentlyRotated = await this.cacheManager.get<string>(
        this.previousRefreshTokenKey(payload.sub),
      );
      if (recentlyRotated && recentlyRotated === refreshToken) {
        return {
          access_token: await this.generateAccessToken(user),
          refresh_token: storedToken,
        };
      }

      // Outside the window this is a replay of a long-retired token: either
      // it leaked, or an attacker rotated ahead of the real user. There is no
      // way to tell which party is legitimate, so end every session and make
      // both re-authenticate.
      await this.revokeRefreshTokens(payload.sub);
      throw new UnauthorizedException(
        'Refresh token reuse detected; all sessions have been revoked',
      );
    }

    const newRefreshToken = await this.generateRefreshToken(user);
    await this.cacheManager.set(
      this.previousRefreshTokenKey(user.id),
      refreshToken,
      this.REFRESH_ROTATION_GRACE,
    );
    await this.cacheManager.set(
      this.refreshTokenKey(user.id),
      newRefreshToken,
      this.getRefreshTokenTtlMs(),
    );

    return {
      access_token: await this.generateAccessToken(user),
      refresh_token: newRefreshToken,
    };
  }

  async register(email: string, password: string, name: string) {
    const existingUser = await this.usersService.findByEmail(email);
    if (existingUser) {
      throw new ConflictException('User already exists');
    }

    // Password strength validation
    if (!this.isPasswordStrong(password)) {
      throw new BadRequestException(
        'Password must be at least 8 characters long and contain uppercase, lowercase, numbers, and special characters',
      );
    }

    const user = await this.usersService.create(email, password, name);

    // Fire-and-forget welcome email so registration is not blocked by email failures
    this.sendWelcomeEmail(user).catch((err: unknown) => {
      const message =
        err instanceof Error ? err.message : JSON.stringify(err ?? {});
      console.error('Failed to send welcome email:', message);
    });

    return this.login(user);
  }

  async logout(userId: string) {
    await this.revokeRefreshTokens(userId);
    return { message: 'Successfully logged out' };
  }

  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      // Don't reveal if user exists or not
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
        subject: 'Reset your ReVibe password',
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
    await this.revokeRefreshTokens(user.id);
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
    const payload = {
      email: user.email,
      sub: user.id,
      role: user.role,
      name: user.name,
      iat: Math.floor(Date.now() / 1000),
    };
    return this.jwtService.sign(payload, {
      secret: this.configService.get('JWT_SECRET'),
      expiresIn: this.configService.get('JWT_EXPIRES_IN'),
    });
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  private async generateRefreshToken(user: User): Promise<string> {
    const payload = {
      email: user.email,
      sub: user.id,
      tokenType: 'refresh',
      iat: Math.floor(Date.now() / 1000),
    };
    return this.jwtService.sign(payload, {
      secret: this.configService.get('JWT_REFRESH_SECRET'),
      expiresIn: this.configService.get('REFRESH_TOKEN_EXPIRES_IN'),
    });
  }

  private refreshTokenKey(userId: string): string {
    return `refresh_token:${userId}`;
  }

  private previousRefreshTokenKey(userId: string): string {
    return `refresh_token_prev:${userId}`;
  }

  // Ends every session for a user: the live token and any token still inside
  // the rotation grace window.
  private async revokeRefreshTokens(userId: string): Promise<void> {
    await Promise.all([
      this.cacheManager.del(this.refreshTokenKey(userId)),
      this.cacheManager.del(this.previousRefreshTokenKey(userId)),
    ]);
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

  private async sendWelcomeEmail(user: User): Promise<void> {
    // APP_URL can be a comma-separated origin list; link to the primary one
    const appUrl = this.getPrimaryAppUrl() || '';
    const subject = 'Welcome to Second-Hand Exchange';
    const verificationHint = appUrl
      ? `<p>You can start exploring right away at <a href="${appUrl}">${appUrl}</a>.</p>`
      : '';

    await this.emailService.sendEmail({
      to: user.email,
      subject,
      html: `
        <h1>Hi ${user.name || 'there'}, welcome aboard!</h1>
        <p>Your account has been created successfully.</p>
        ${verificationHint}
        <p>If you did not sign up, please ignore this email.</p>
      `,
    });
  }

  // REFRESH_TOKEN_EXPIRES_IN is a JWT duration string like '7d'; the cache
  // TTL must be a number of milliseconds.
  private getRefreshTokenTtlMs(): number {
    const value = this.configService.get<string>('REFRESH_TOKEN_EXPIRES_IN');
    if (!value) return this.DEFAULT_REFRESH_TOKEN_TTL;

    const directNumber = Number(value);
    if (!Number.isNaN(directNumber) && directNumber > 0) {
      return directNumber * 1000; // bare numbers are seconds (JWT convention)
    }

    const match = /^(\d+)\s*([smhd])$/i.exec(value.trim());
    if (!match) return this.DEFAULT_REFRESH_TOKEN_TTL;

    const amount = Number(match[1]);
    const multipliers: Record<string, number> = {
      s: 1000,
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
    };
    return amount * multipliers[match[2].toLowerCase()];
  }

  private getPrimaryAppUrl(): string | null {
    const raw = this.configService.get<string>('APP_URL');
    if (!raw) return null;

    const primary = raw
      .split(',')
      .map((value) => value.trim())
      .find(Boolean);

    if (!primary) return null;
    return primary.endsWith('/') ? primary.slice(0, -1) : primary;
  }
}
