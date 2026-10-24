import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { Cache, createCache } from 'cache-manager';
import { EmailService } from 'src/email/email.service';
import { UsersService } from 'src/users/users.service';
import {
  AuthProvider,
  User,
  UserRole,
} from '../users/entities/user/user.entity';
import { AuthService } from './auth.service';
import { EmailVerificationService } from './email-verification.service';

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
    createPendingAccount: jest.Mock;
    findById: jest.Mock;
    updatePassword: jest.Mock;
    clearPendingEmailChange: jest.Mock;
  };
  let jwtService: { sign: jest.Mock; verifyAsync: jest.Mock };
  let configService: { get: jest.Mock };
  let emailService: { sendEmail: jest.Mock };
  let emailVerificationService: { sendVerificationEmail: jest.Mock };
  let cacheManager: {
    get: jest.Mock;
    set: jest.Mock;
    del: jest.Mock;
  };

  beforeEach(async () => {
    usersService = {
      findByEmail: jest.fn(),
      findByEmailWithPassword: jest.fn(),
      createPendingAccount: jest.fn(),
      findById: jest.fn(),
      updatePassword: jest.fn(),
      clearPendingEmailChange: jest.fn().mockResolvedValue(undefined),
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

    emailVerificationService = {
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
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
        {
          provide: EmailVerificationService,
          useValue: emailVerificationService,
        },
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
      const user = makeUser({ password: hashed, emailVerifiedAt: new Date() });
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

    // A pending signup isn't an account yet: the right password fails the
    // same way a wrong one does, and counts toward the lockout
    it('treats an unverified signup like a wrong password', async () => {
      const user = makeUser({
        password: await bcrypt.hash('Strong1!', 10),
        emailVerifiedAt: null,
      });
      cacheManager.get.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      usersService.findByEmailWithPassword.mockResolvedValue(user);

      const result = await service.validateUser(user.email, 'Strong1!');

      expect(result).toBeNull();
      expect(cacheManager.set).toHaveBeenCalledWith(
        `login_attempts:${user.email}`,
        1,
        15 * 60 * 1000,
      );
      expect(cacheManager.del).not.toHaveBeenCalled();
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

  describe('demoLogin', () => {
    const enableDemoLogin = () => {
      const settings = configService.get.getMockImplementation() as (
        key: string,
      ) => string | undefined;
      configService.get.mockImplementation((key: string) =>
        key === 'DEMO_LOGIN_ENABLED' ? 'true' : settings(key),
      );
    };

    // Off by default: anyone could act as the seeded admin
    it('reads as a missing route unless DEMO_LOGIN_ENABLED is true', async () => {
      await expect(service.demoLogin('admin')).rejects.toThrow(
        NotFoundException,
      );
      expect(usersService.findByEmail).not.toHaveBeenCalled();
    });

    it('starts a session for the seeded account of that role', async () => {
      enableDemoLogin();
      const seller = makeUser({ id: 'seller-1', email: 'seller1@revibe.dev' });
      usersService.findByEmail.mockResolvedValue(seller);

      const result = await service.demoLogin('seller');

      expect(usersService.findByEmail).toHaveBeenCalledWith(
        'seller1@revibe.dev',
      );
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.stringMatching(/^refresh_token:seller-1:/),
        expect.any(String),
        expect.any(Number),
      );
      expect(result.user).toEqual(
        expect.objectContaining({
          id: 'seller-1',
          email: 'seller1@revibe.dev',
        }),
      );
    });

    it('says so when the seed has not created the account', async () => {
      enableDemoLogin();
      usersService.findByEmail.mockResolvedValue(null);

      await expect(service.demoLogin('buyer')).rejects.toThrow(
        new NotFoundException(
          'The demo buyer account does not exist; run the seed',
        ),
      );
    });
  });

  describe('login', () => {
    it('returns access/refresh tokens and stores the refresh token under a new session', async () => {
      const user = makeUser();
      jwtService.sign
        .mockReturnValueOnce('access-token')
        .mockReturnValueOnce('refresh-token');

      const result = await service.login(user);

      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.stringMatching(/^refresh_token:user-1:[0-9a-f-]{36}$/),
        'refresh-token',
        7 * 24 * 60 * 60 * 1000,
      );
      // Other sessions are none of a new login's business
      expect(cacheManager.del).not.toHaveBeenCalled();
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
          emailVerifiedAt: null,
        },
      });
    });

    it('signs typed tokens and keys the session by the id inside the refresh token', async () => {
      const user = makeUser();

      await service.login(user);

      const [[accessPayload, accessOptions], [refreshPayload, refreshOptions]] =
        jwtService.sign.mock.calls as [
          [Record<string, unknown>, { secret: string }],
          [Record<string, unknown>, { secret: string }],
        ];
      expect(accessPayload).toMatchObject({
        sub: user.id,
        role: user.role,
        tokenType: 'access',
      });
      expect(accessOptions.secret).toBe('jwt-secret');
      expect(refreshPayload).toMatchObject({
        sub: user.id,
        tokenType: 'refresh',
      });
      expect(typeof refreshPayload.sessionId).toBe('string');
      expect(typeof refreshPayload.sessionStartedAt).toBe('number');
      expect(refreshOptions.secret).toBe('jwt-refresh-secret');

      const [key] = cacheManager.set.mock.calls[0] as [string];
      expect(key).toBe(
        `refresh_token:${user.id}:${String(refreshPayload.sessionId)}`,
      );
    });

    it('gives every login its own session', async () => {
      const user = makeUser();

      await service.login(user);
      await service.login(user);

      const [[firstKey], [secondKey]] = cacheManager.set.mock.calls as [
        [string],
        [string],
      ];
      expect(firstKey).not.toBe(secondKey);
    });
  });

  describe('refreshToken', () => {
    const refreshPayload = {
      sub: 'user-1',
      email: 'user@test.com',
      tokenType: 'refresh',
      sessionId: 'session-1',
      sessionStartedAt: 1_000,
      jti: 'jti-1',
      iat: 123,
    };
    const liveKey = 'refresh_token:user-1:session-1';
    const previousKey = 'refresh_token_prev:user-1:session-1';

    // Serves cache reads from a fixed set of entries; anything else misses
    const cacheHolds = (entries: Record<string, unknown>) =>
      cacheManager.get.mockImplementation((key: string) =>
        Promise.resolve(entries[key] ?? null),
      );

    // Both tokens come from jwtService.sign; tell them apart by which secret
    // the caller signed with.
    const signDistinctTokens = () =>
      jwtService.sign.mockImplementation(
        (_payload: unknown, options: { secret: string }) =>
          options.secret === 'jwt-refresh-secret'
            ? 'new-refresh-token'
            : 'new-access-token',
      );

    it('rotates the refresh token within its session and returns both tokens', async () => {
      const token = 'refresh-token';
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({ [liveKey]: token });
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
        previousKey,
        token,
        30 * 1000,
      );
      // ...and replaced as the session's live token
      expect(cacheManager.set).toHaveBeenCalledWith(
        liveKey,
        'new-refresh-token',
        expect.any(Number),
      );

      // The successor stays in the same session, with the same start time
      const refreshSign = (
        jwtService.sign.mock.calls as [
          Record<string, unknown>,
          { secret: string },
        ][]
      ).find(([, options]) => options.secret === 'jwt-refresh-secret');
      expect(refreshSign?.[0]).toMatchObject({
        sessionId: 'session-1',
        sessionStartedAt: 1_000,
      });
    });

    // Two tabs share one cookie, so both can refresh before either sees the
    // new token. That must not look like an attack.
    it('accepts a just-rotated token within the grace window without rotating again', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({ [liveKey]: 'live-token', [previousKey]: 'stale-token' });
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

    it('revokes only the replayed session when a long-retired token comes back', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({ [liveKey]: 'live-token' });
      usersService.findById.mockResolvedValue(
        makeUser({ id: refreshPayload.sub }),
      );

      await expect(service.refreshToken('leaked-token')).rejects.toThrow(
        new UnauthorizedException(
          'Refresh token reuse detected; this session has been revoked',
        ),
      );

      // The user's other sessions never shared this chain, so only this
      // session's keys go
      expect(cacheManager.del).toHaveBeenCalledTimes(2);
      expect(cacheManager.del).toHaveBeenCalledWith(liveKey);
      expect(cacheManager.del).toHaveBeenCalledWith(previousKey);
    });

    it('throws when no token is stored for the session', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({});

      await expect(service.refreshToken('refresh-token')).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(usersService.findById).not.toHaveBeenCalled();
    });

    it('throws when user for refresh token no longer exists', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({ [liveKey]: 'refresh-token' });
      usersService.findById.mockResolvedValue(null);

      await expect(service.refreshToken('refresh-token')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects a token that is not a refresh token', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        ...refreshPayload,
        tokenType: 'access',
      });

      await expect(service.refreshToken('access-token')).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(cacheManager.get).not.toHaveBeenCalled();
    });

    // Tokens minted before per-login sessions carry no session to rotate in
    it('rejects a refresh token that belongs to no session', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        email: 'user@test.com',
        tokenType: 'refresh',
        iat: 123,
      });

      await expect(service.refreshToken('old-token')).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
    });

    it('rejects a session that started before every session was revoked', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({
        [liveKey]: 'refresh-token',
        'sessions_revoked_at:user-1': 2_000,
      });

      await expect(service.refreshToken('refresh-token')).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(usersService.findById).not.toHaveBeenCalled();
    });

    it('keeps a session that started after every session was revoked', async () => {
      jwtService.verifyAsync.mockResolvedValue(refreshPayload);
      cacheHolds({
        [liveKey]: 'refresh-token',
        'sessions_revoked_at:user-1': 500,
      });
      usersService.findById.mockResolvedValue(
        makeUser({ id: refreshPayload.sub }),
      );
      signDistinctTokens();

      await expect(service.refreshToken('refresh-token')).resolves.toEqual({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      });
    });
  });

  describe('register', () => {
    it('passes on the conflict for an address a verified account has', async () => {
      usersService.createPendingAccount.mockRejectedValue(
        new ConflictException('User already exists'),
      );

      await expect(
        service.register('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(new ConflictException('User already exists'));
      expect(
        emailVerificationService.sendVerificationEmail,
      ).not.toHaveBeenCalled();
    });

    it('throws when password is weak', async () => {
      await expect(
        service.register('user@test.com', 'weak', 'User'),
      ).rejects.toThrow(BadRequestException);
      expect(usersService.createPendingAccount).not.toHaveBeenCalled();
    });

    it('saves a pending account and emails its link, with no session', async () => {
      const user = makeUser({ emailVerifiedAt: null });
      usersService.createPendingAccount.mockResolvedValue(user);
      const loginSpy = jest.spyOn(service, 'login');

      const result = await service.register(user.email, 'Strong1!', user.name);

      expect(usersService.createPendingAccount).toHaveBeenCalledWith(
        user.email,
        'Strong1!',
        user.name,
      );
      expect(
        emailVerificationService.sendVerificationEmail,
      ).toHaveBeenCalledWith(user);
      expect(loginSpy).not.toHaveBeenCalled();
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(result).toEqual({ email: user.email });
    });

    // Without the email the signup can't be completed, so the person has to
    // hear that it failed
    it('fails when the link email cannot be sent', async () => {
      usersService.createPendingAccount.mockResolvedValue(makeUser());
      emailVerificationService.sendVerificationEmail.mockRejectedValue(
        new ServiceUnavailableException('Email service is not configured'),
      );

      await expect(
        service.register('user@test.com', 'Strong1!', 'User'),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('logout', () => {
    it('ends only the session named by the refresh token', async () => {
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        email: 'user@test.com',
        tokenType: 'refresh',
        sessionId: 'session-1',
        sessionStartedAt: 1_000,
        jti: 'jti-1',
        iat: 123,
      });

      const result = await service.logout('refresh-token');

      expect(jwtService.verifyAsync).toHaveBeenCalledWith('refresh-token', {
        secret: 'jwt-refresh-secret',
      });
      expect(cacheManager.del).toHaveBeenCalledTimes(2);
      expect(cacheManager.del).toHaveBeenCalledWith(
        'refresh_token:user-1:session-1',
      );
      expect(cacheManager.del).toHaveBeenCalledWith(
        'refresh_token_prev:user-1:session-1',
      );
      expect(result).toEqual({ message: 'Successfully logged out' });
    });

    it('succeeds without revoking anything when no usable refresh token is presented', async () => {
      jwtService.verifyAsync.mockRejectedValue(new Error('jwt expired'));

      await expect(service.logout('expired-token')).resolves.toEqual({
        message: 'Successfully logged out',
      });
      await expect(service.logout(null)).resolves.toEqual({
        message: 'Successfully logged out',
      });
      expect(cacheManager.del).not.toHaveBeenCalled();
    });
  });

  describe('requestPasswordReset', () => {
    it('does nothing when user is not found', async () => {
      usersService.findByEmail.mockResolvedValue(null);

      await service.requestPasswordReset('missing@test.com');
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    // Otherwise a reset would be a way round the signup link
    it('does nothing for a signup that was never verified', async () => {
      usersService.findByEmail.mockResolvedValue(
        makeUser({ emailVerifiedAt: null }),
      );

      await service.requestPasswordReset('user@test.com');
      expect(cacheManager.set).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it('stores hashed reset token and sends reset link when user exists', async () => {
      const user = makeUser({ emailVerifiedAt: new Date() });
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
      expect(payload.subject).toBe('Reset your Relist password');
      expect(payload.html).toContain('/auth/reset-password?token=');
      expect(payload.html).toContain(`email=${encodeURIComponent(user.email)}`);
    });

    it('falls back to showing token text when APP_URL is unavailable', async () => {
      usersService.findByEmail.mockResolvedValue(
        makeUser({ emailVerifiedAt: new Date() }),
      );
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
      const before = Date.now();

      await service.resetPassword(user.email, 'token-123', 'Strong1!');

      // Sessions have a key each and cannot be listed, so the reset records
      // when it happened and refresh refuses any session that started earlier
      const markerCall = (
        cacheManager.set.mock.calls as [string, unknown, number][]
      ).find(([key]) => key === `sessions_revoked_at:${user.id}`);
      expect(markerCall).toBeDefined();
      const [, revokedAt, ttl] = markerCall!;
      expect(revokedAt).toBeGreaterThanOrEqual(before);
      expect(ttl).toBe(2 * 7 * 24 * 60 * 60 * 1000);
    });

    // The email-change notice tells the owner to reset their password if
    // they didn't ask for the change, so the reset must actually stop it
    it('cancels a pending email change', async () => {
      const user = makeUser();
      usersService.findByEmail.mockResolvedValue(user);
      cacheManager.get.mockResolvedValue(await bcrypt.hash('token-123', 10));

      await service.resetPassword(user.email, 'token-123', 'Strong1!');

      expect(usersService.clearPendingEmailChange).toHaveBeenCalledWith(
        user.id,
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

  describe('configuration', () => {
    const buildWith = (secrets: Record<string, string>) =>
      new AuthService(
        usersService as unknown as UsersService,
        jwtService as unknown as JwtService,
        { get: (key: string) => secrets[key] } as unknown as ConfigService,
        emailService as unknown as EmailService,
        cacheManager as unknown as Cache,
        emailVerificationService as unknown as EmailVerificationService,
      );
    const secrets = {
      JWT_SECRET: 'jwt-secret',
      JWT_REFRESH_SECRET: 'jwt-refresh-secret',
    };
    const signedExpiresIn = () =>
      (jwtService.sign.mock.calls as [unknown, { expiresIn: unknown }][]).map(
        ([, options]) => options.expiresIn,
      );

    it('refuses to start without a refresh secret', () => {
      expect(() => buildWith({ JWT_SECRET: 'jwt-secret' })).toThrow(
        'JWT_REFRESH_SECRET is not defined in the configuration',
      );
    });

    it('refuses to start when both token kinds would share one secret', () => {
      expect(() =>
        buildWith({ JWT_SECRET: 'same', JWT_REFRESH_SECRET: 'same' }),
      ).toThrow('JWT_REFRESH_SECRET must be different from JWT_SECRET');
    });

    // Unset used to reach jsonwebtoken as expiresIn: undefined, which threw
    // on every login and refresh
    it('signs with 15m / 7d lifetimes when neither variable is set', async () => {
      await buildWith(secrets).login(makeUser());

      expect(signedExpiresIn()).toEqual([15 * 60, 7 * 24 * 60 * 60]);
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.stringMatching(/^refresh_token:/),
        'signed-token',
        7 * 24 * 60 * 60 * 1000,
      );
    });

    // The old cache-TTL parser fell back to 7 days for these while the JWT
    // itself honoured them
    it('gives the JWT and the cache TTL the same lifetime for longhand units', async () => {
      await buildWith({
        ...secrets,
        JWT_EXPIRES_IN: '1 hour',
        REFRESH_TOKEN_EXPIRES_IN: '30 days',
      }).login(makeUser());

      expect(signedExpiresIn()).toEqual([60 * 60, 30 * 24 * 60 * 60]);
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.any(String),
        'signed-token',
        30 * 24 * 60 * 60 * 1000,
      );
    });

    it('reads a bare number as milliseconds, as jsonwebtoken does', async () => {
      await buildWith({
        ...secrets,
        REFRESH_TOKEN_EXPIRES_IN: '86400000',
      }).login(makeUser());

      expect(signedExpiresIn()[1]).toBe(24 * 60 * 60);
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.any(String),
        'signed-token',
        86_400_000,
      );
    });

    it('refuses to start with a lifetime it cannot parse', () => {
      expect(() =>
        buildWith({ ...secrets, REFRESH_TOKEN_EXPIRES_IN: 'one week' }),
      ).toThrow(
        "REFRESH_TOKEN_EXPIRES_IN must be a duration such as '15m', '7d' or '30 days' (got 'one week')",
      );
      expect(() => buildWith({ ...secrets, JWT_EXPIRES_IN: '900' })).toThrow(
        /JWT_EXPIRES_IN is '900', which is 900 ms/,
      );
    });
  });
});

// The tests above stub the JWT service and the cache. These run the real
// ones, so a session bug cannot hide behind a mock.
describe('AuthService sessions (real JwtService and cache)', () => {
  const config: Record<string, string> = {
    JWT_SECRET: 'access-secret',
    JWT_REFRESH_SECRET: 'refresh-secret',
    JWT_EXPIRES_IN: '15m',
    REFRESH_TOKEN_EXPIRES_IN: '7d',
    APP_URL: 'http://localhost:3000',
  };
  const user = makeUser({ emailVerifiedAt: new Date() });
  let service: AuthService;
  let emailService: { sendEmail: jest.Mock };
  let now: number;

  // Moves the clock on, so steps that compare timestamps never share a
  // millisecond
  const tick = () => {
    now += 1000;
  };

  beforeEach(() => {
    now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    emailService = { sendEmail: jest.fn().mockResolvedValue(undefined) };
    service = new AuthService(
      {
        findById: jest.fn().mockResolvedValue(user),
        findByEmail: jest.fn().mockResolvedValue(user),
        updatePassword: jest.fn().mockResolvedValue(undefined),
        clearPendingEmailChange: jest.fn().mockResolvedValue(undefined),
      } as unknown as UsersService,
      new JwtService({ secret: config.JWT_SECRET }),
      { get: (key: string) => config[key] } as unknown as ConfigService,
      emailService as unknown as EmailService,
      createCache(),
      {
        sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
      } as unknown as EmailVerificationService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // The bug this layout fixes: one refresh token per user meant the phone's
  // login retired the laptop's token, and the laptop's next refresh then
  // looked like a replay and logged both out
  it('keeps the first device signed in after a second device logs in', async () => {
    const laptop = await service.login(user);
    tick();
    const phone = await service.login(user);
    tick();

    await expect(
      service.refreshToken(laptop.refresh_token),
    ).resolves.toHaveProperty('refresh_token');
    await expect(
      service.refreshToken(phone.refresh_token),
    ).resolves.toHaveProperty('refresh_token');
  });

  it('revokes only the session whose retired token is replayed', async () => {
    const laptop = await service.login(user);
    const phone = await service.login(user);

    // Two rotations push the laptop's first token out of the grace slot
    const rotated = await service.refreshToken(laptop.refresh_token);
    const latest = await service.refreshToken(rotated.refresh_token);

    await expect(service.refreshToken(laptop.refresh_token)).rejects.toThrow(
      'Refresh token reuse detected',
    );
    await expect(service.refreshToken(latest.refresh_token)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.refreshToken(phone.refresh_token),
    ).resolves.toHaveProperty('refresh_token');
  });

  it('logs out one device without touching the other', async () => {
    const laptop = await service.login(user);
    const phone = await service.login(user);

    await service.logout(laptop.refresh_token);

    await expect(service.refreshToken(laptop.refresh_token)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.refreshToken(phone.refresh_token),
    ).resolves.toHaveProperty('refresh_token');
  });

  it('ends every earlier session on password reset, but not later logins', async () => {
    const laptop = await service.login(user);
    const phone = await service.login(user);
    tick();

    await service.requestPasswordReset(user.email);
    const [{ html }] = emailService.sendEmail.mock.calls[0] as [
      { html: string },
    ];
    const resetToken = /token=([^&"]+)/.exec(html)?.[1] ?? '';
    await service.resetPassword(user.email, resetToken, 'NewStrong1!');
    tick();
    const afterReset = await service.login(user);

    await expect(service.refreshToken(laptop.refresh_token)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(service.refreshToken(phone.refresh_token)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.refreshToken(afterReset.refresh_token),
    ).resolves.toHaveProperty('refresh_token');
  });

  // With the variables unset, every login and refresh used to answer 500
  it('logs in and refreshes with the default lifetimes when none are configured', async () => {
    const unconfigured: Record<string, string> = {
      JWT_SECRET: config.JWT_SECRET,
      JWT_REFRESH_SECRET: config.JWT_REFRESH_SECRET,
    };
    const jwtService = new JwtService({ secret: config.JWT_SECRET });
    service = new AuthService(
      {
        findById: jest.fn().mockResolvedValue(user),
      } as unknown as UsersService,
      jwtService,
      { get: (key: string) => unconfigured[key] } as unknown as ConfigService,
      emailService as unknown as EmailService,
      createCache(),
      {} as EmailVerificationService,
    );

    const session = await service.login(user);
    const rotated = await service.refreshToken(session.refresh_token);

    const lifetime = (token: string) => {
      const { iat, exp } = jwtService.decode<{ iat: number; exp: number }>(
        token,
      );
      return exp - iat;
    };
    expect(lifetime(session.access_token)).toBe(15 * 60);
    expect(lifetime(session.refresh_token)).toBe(7 * 24 * 60 * 60);
    expect(lifetime(rotated.access_token)).toBe(15 * 60);
  });
});
