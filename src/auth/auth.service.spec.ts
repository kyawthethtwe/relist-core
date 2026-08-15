import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { Cache } from 'cache-manager';
import { EmailService } from 'src/email/email.service';
import { UsersService } from 'src/users/users.service';
import {
  AuthProvider,
  User,
  UserRole,
} from '../users/entities/user/user.entity';
import { AuthService } from './auth.service';

const makeUser = (overrides: Partial<User> = {}): User =>
  ({
    id: 'user-1',
    email: 'user@test.com',
    phone: '+660000000',
    avatarUrl: 'https://example.com/avatar.jpg',
    address: {
      street: '123 Main St',
      city: 'Bangkok',
      state: 'Bangkok',
      zipCode: '10110',
      country: 'Thailand',
    },
    password: 'hashed-password',
    name: 'Test User',
    stripeCustomerId: undefined as unknown as string,
    provider: AuthProvider.EMAIL,
    role: UserRole.USER,
    products: [],
    favorites: [],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }) as User;

describe('AuthService', () => {
  let service: AuthService;
  let usersService: {
    findByEmail: jest.Mock;
    findByEmailWithPassword: jest.Mock;
    create: jest.Mock;
    findById: jest.Mock;
    updatePassword: jest.Mock;
  };
  let jwtService: { sign: jest.Mock; verifyAsync: jest.Mock };
  let configService: { get: jest.Mock };
  let emailService: { sendEmail: jest.Mock };
  let cacheManager: {
    get: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
  };

  beforeEach(async () => {
    usersService = {
      findByEmail: jest.fn(),
      findByEmailWithPassword: jest.fn(),
      create: jest.fn(),
      findById: jest.fn(),
      updatePassword: jest.fn(),
    };

    jwtService = {
      sign: jest.fn().mockReturnValue('signed-token'),
      verifyAsync: jest.fn(),
    };

    configService = {
      get: jest.fn((key: string) => {
        const map: Record<string, string> = {
          JWT_SECRET: 'jwt-secret',
          JWT_EXPIRES_IN: '15m',
          JWT_REFRESH_SECRET: 'jwt-refresh-secret',
          REFRESH_TOKEN_EXPIRES_IN: '7d',
          APP_URL: 'http://localhost:3000',
        };
        return map[key];
      }),
    };

    emailService = {
      sendEmail: jest.fn().mockResolvedValue(undefined),
    };

    cacheManager = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: usersService },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: configService },
        { provide: EmailService, useValue: emailService },
        { provide: CACHE_MANAGER, useValue: cacheManager as unknown as Cache },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('validateUser', () => {
    it('throws when max login attempts are reached', async () => {
      cacheManager.get.mockResolvedValue(5);

      await expect(
        service.validateUser('user@test.com', 'Strong1!'),
      ).rejects.toThrow(
        new UnauthorizedException(
          'Too many login attempts. Please try again later.',
        ),
      );
    });

    it('returns user without password and resets attempts on valid credentials', async () => {
      const password = 'Strong1!';
      const hashed = await bcrypt.hash(password, 10);
      const user = makeUser({ password: hashed });
      cacheManager.get.mockResolvedValue(0);
      usersService.findByEmailWithPassword.mockResolvedValue(user);

      const result = await service.validateUser(user.email, password);

      expect(result).toEqual(
        expect.objectContaining({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        }),
      );
      expect((result as Record<string, unknown>).password).toBeUndefined();
      expect(cacheManager.del).toHaveBeenCalledWith(
        `login_attempts:${user.email}`,
      );
    });

    it('increments login attempts and returns null on invalid credentials', async () => {
      const user = makeUser({ password: await bcrypt.hash('Strong1!', 10) });
      cacheManager.get.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      usersService.findByEmailWithPassword.mockResolvedValue(user);

      const result = await service.validateUser(user.email, 'Wrong1!');

      expect(result).toBeNull();
      expect(cacheManager.set).toHaveBeenCalledWith(
        `login_attempts:${user.email}`,
        1,
        15 * 60 * 1000,
      );
    });
  });

  describe('login', () => {
    it('returns access/refresh tokens and stores refresh token in cache', async () => {
      const user = makeUser();
      jwtService.sign
        .mockReturnValueOnce('access-token')
        .mockReturnValueOnce('refresh-token');

      const result = await service.login(user);

      expect(cacheManager.set).toHaveBeenCalledWith(
        `refresh_token:${user.id}`,
        'refresh-token',
        7 * 24 * 60 * 60 * 1000,
      );
      expect(result).toEqual({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          phone: user.phone,
          avatarUrl: user.avatarUrl,
          address: user.address,
        },
      });
    });
  });

  describe('refreshToken', () => {
    const refreshPayload = {
      sub: 'user-1',
      email: 'user@test.com',
      tokenType: 'refresh',
      iat: 123,
    };

    // Both tokens come from jwtService.sign; tell them apart by which secret
    // the caller signed with.
    const signDistinctTokens = () =>
      jwtService.sign.mockImplementation(
        (_payload: unknown, options: { secret: string }) =>
          options.secret === 'jwt-refresh-secret'
            ? 'new-refresh-token'
            : 'new-access-token',
      );

    it('rotates the refresh token and returns both tokens', async () => {
      const token = 'refresh-token';
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheManager.get.mockResolvedValue(token);
      usersService.findById.mockResolvedValue(
        makeUser({ id: refreshPayload.sub }),
      );
      signDistinctTokens();

      const result = await service.refreshToken(token);

      expect(jwtService.verifyAsync).toHaveBeenCalledWith(token, {
        secret: 'jwt-refresh-secret',
      });
      expect(result).toEqual({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      });

      // The presented token is retired into the grace window...
      expect(cacheManager.set).toHaveBeenCalledWith(
        'refresh_token_prev:user-1',
        token,
        30 * 1000,
      );
      // ...and replaced as the live token
      expect(cacheManager.set).toHaveBeenCalledWith(
        'refresh_token:user-1',
        'new-refresh-token',
        expect.any(Number),
      );
    });

    // Two tabs share one cookie, so both can refresh before either sees the
    // new token. That must not look like an attack.
    it('accepts a just-rotated token within the grace window without rotating again', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheManager.get.mockImplementation((key: string) =>
        key === 'refresh_token:user-1'
          ? Promise.resolve('live-token')
          : Promise.resolve('stale-token'),
      );
      usersService.findById.mockResolvedValue(
        makeUser({ id: refreshPayload.sub }),
      );
      signDistinctTokens();

      const result = await service.refreshToken('stale-token');

      // Handed the live token back, not a newly minted one
      expect(result).toEqual({
        access_token: 'new-access-token',
        refresh_token: 'live-token',
      });
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(cacheManager.del).not.toHaveBeenCalled();
    });

    it('revokes every session when a long-retired token is replayed', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheManager.get.mockImplementation((key: string) =>
        key === 'refresh_token:user-1'
          ? Promise.resolve('live-token')
          : Promise.resolve(undefined),
      );
      usersService.findById.mockResolvedValue(
        makeUser({ id: refreshPayload.sub }),
      );

      await expect(service.refreshToken('leaked-token')).rejects.toThrow(
        new UnauthorizedException(
          'Refresh token reuse detected; all sessions have been revoked',
        ),
      );

      expect(cacheManager.del).toHaveBeenCalledWith('refresh_token:user-1');
      expect(cacheManager.del).toHaveBeenCalledWith(
        'refresh_token_prev:user-1',
      );
    });

    it('throws when no token is stored for the user', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheManager.get.mockResolvedValue(undefined);

      await expect(service.refreshToken('refresh-token')).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(usersService.findById).not.toHaveBeenCalled();
    });

    it('throws when user for refresh token no longer exists', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        email: 'user@test.com',
        tokenType: 'refresh',
        iat: 123,
      });
      cacheManager.get.mockResolvedValue('refresh-token');
      usersService.findById.mockResolvedValue(null);

      await expect(service.refreshToken('refresh-token')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('register', () => {
    it('throws when email already exists', async () => {
      usersService.findByEmail.mockResolvedValue(makeUser());

      await expect(
        service.register('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
    });

    it('throws when password is weak', async () => {
      usersService.findByEmail.mockResolvedValue(null);

      await expect(
        service.register('user@test.com', 'weak', 'User'),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates user, logs in, and triggers welcome email without blocking register', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(user);
      const loginSpy = jest.spyOn(service, 'login').mockResolvedValue({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          phone: user.phone,
          avatarUrl: user.avatarUrl,
          address: user.address,
        },
      });

      const result = await service.register(user.email, 'Strong1!', user.name);

      expect(usersService.create).toHaveBeenCalledWith(
        user.email,
        'Strong1!',
        user.name,
      );
      expect(loginSpy).toHaveBeenCalledWith(user);
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: user.email,
          subject: 'Welcome to Second-Hand Exchange',
        }),
      );
      expect(result.user.email).toBe(user.email);
    });
  });

  describe('logout', () => {
    it('deletes refresh token from cache', async () => {
      const result = await service.logout('user-1');

      expect(cacheManager.del).toHaveBeenCalledWith('refresh_token:user-1');
      expect(result).toEqual({ message: 'Successfully logged out' });
    });
  });

  describe('requestPasswordReset', () => {
    it('does nothing when user is not found', async () => {
      usersService.findByEmail.mockResolvedValue(null);

      await service.requestPasswordReset('missing@test.com');
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it('stores hashed reset token and sends reset link when user exists', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);

      await service.requestPasswordReset(user.email);

      expect(cacheManager.set).toHaveBeenCalledTimes(1);
      const [key, value, ttl] = cacheManager.set.mock.calls[0] as [
        string,
        string,
        number,
      ];
      expect(key).toBe(`password_reset:${user.email}`);
      expect(typeof value).toBe('string');
      expect(ttl).toBe(60 * 60 * 1000);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);

      const [payload] = emailService.sendEmail.mock.calls[0] as [
        { to: string; subject: string; html: string },
      ];
      expect(payload.to).toBe(user.email);
      expect(payload.subject).toBe('Reset your ReVibe password');
      expect(payload.html).toContain('/auth/reset-password?token=');
      expect(payload.html).toContain(`email=${encodeURIComponent(user.email)}`);
    });

    it('falls back to showing token text when APP_URL is unavailable', async () => {
      usersService.findByEmail.mockResolvedValue(makeUser());
      configService.get.mockImplementation((key: string) => {
        const map: Record<string, string | undefined> = {
          JWT_SECRET: 'jwt-secret',
          JWT_EXPIRES_IN: '15m',
          JWT_REFRESH_SECRET: 'jwt-refresh-secret',
          REFRESH_TOKEN_EXPIRES_IN: '7d',
          APP_URL: undefined,
        };
        return map[key];
      });

      await service.requestPasswordReset('user@test.com');
      const [payload] = emailService.sendEmail.mock.calls[0] as [
        { html: string },
      ];
      expect(payload.html).toContain('Use this token to reset your password:');
    });
  });

  describe('resetPassword', () => {
    it('throws when user is missing', async () => {
      usersService.findByEmail.mockResolvedValue(null);

      await expect(
        service.resetPassword('missing@test.com', 'token', 'Strong1!'),
      ).rejects.toThrow(new NotFoundException('User not found'));
    });

    it('throws when reset token is expired', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);
      cacheManager.get.mockResolvedValue(null);

      await expect(
        service.resetPassword(user.email, 'token', 'Strong1!'),
      ).rejects.toThrow(
        new BadRequestException('Password reset token has expired'),
      );
    });

    it('throws when reset token is invalid', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);
      cacheManager.get.mockResolvedValue(
        await bcrypt.hash('another-token', 10),
      );

      await expect(
        service.resetPassword(user.email, 'wrong-token', 'Strong1!'),
      ).rejects.toThrow(
        new BadRequestException('Invalid password reset token'),
      );
    });

    it('updates password and clears reset token when token and password are valid', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);
      cacheManager.get.mockResolvedValue(await bcrypt.hash('token-123', 10));

      await service.resetPassword(user.email, 'token-123', 'Strong1!');

      expect(usersService.updatePassword).toHaveBeenCalledTimes(1);
      const [, hashedPassword] = usersService.updatePassword.mock.calls[0] as [
        string,
        string,
      ];
      expect(await bcrypt.compare('Strong1!', hashedPassword)).toBe(true);
      expect(cacheManager.del).toHaveBeenCalledWith(
        `password_reset:${user.email}`,
      );
    });

    // A reset is the recovery path for a compromised account, so the
    // attacker's refresh token must not survive it
    it('revokes all existing sessions after a successful reset', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);
      cacheManager.get.mockResolvedValue(await bcrypt.hash('token-123', 10));

      await service.resetPassword(user.email, 'token-123', 'Strong1!');

      expect(cacheManager.del).toHaveBeenCalledWith(`refresh_token:${user.id}`);
      expect(cacheManager.del).toHaveBeenCalledWith(
        `refresh_token_prev:${user.id}`,
      );
    });
  });

  describe('validateToken', () => {
    it('returns true when JWT is valid', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1' });

      await expect(service.validateToken('access-token')).resolves.toBe(true);
    });

    it('returns false when JWT verification fails', async () => {
      jwtService.verifyAsync.mockRejectedValue(new Error('invalid'));

      await expect(service.validateToken('access-token')).resolves.toBe(false);
    });
  });
});
