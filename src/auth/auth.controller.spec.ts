import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Request, Response } from 'express';
import {
  AuthProvider,
  User,
  UserRole,
} from '../users/entities/user/user.entity';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';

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

type MockResponse = {
  cookie: jest.Mock;
  clearCookie: jest.Mock;
};

const makeResponse = (): MockResponse => ({
  cookie: jest.fn(),
  clearCookie: jest.fn(),
});

describe('AuthController', () => {
  let controller: AuthController;
  let authService: {
    login: jest.Mock;
    demoLogin: jest.Mock;
    register: jest.Mock;
    refreshToken: jest.Mock;
    logout: jest.Mock;
    requestPasswordReset: jest.Mock;
    resetPassword: jest.Mock;
  };
  let usersService: { getMe: jest.Mock };
  // Read by ConfigService.get at call time, so a test can switch to production
  let nodeEnv: string;

  beforeEach(async () => {
    nodeEnv = 'test';
    authService = {
      login: jest.fn(),
      demoLogin: jest.fn(),
      register: jest.fn(),
      refreshToken: jest.fn(),
      logout: jest.fn(),
      requestPasswordReset: jest.fn(),
      resetPassword: jest.fn(),
    };
    usersService = {
      getMe: jest.fn(),
    };

    const configService = {
      get: jest.fn((key: string) => {
        const map: Record<string, string> = {
          NODE_ENV: nodeEnv,
          JWT_EXPIRES_IN: '15m',
          REFRESH_TOKEN_EXPIRES_IN: '7d',
        };
        return map[key];
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        {
          provide: AuthService,
          useValue: authService,
        },
        {
          provide: ConfigService,
          useValue: configService,
        },
        {
          provide: UsersService,
          useValue: usersService,
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('login sets auth cookies and returns user payload', async () => {
    const user = makeUser();
    const req = { user } as Request & { user: User };
    const res = makeResponse();
    const dto = { email: user.email, password: 'Strong1!' } as LoginDto;
    authService.login.mockResolvedValue({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });

    const result = await controller.login(
      req as never,
      dto,
      res as unknown as Response,
    );

    expect(authService.login).toHaveBeenCalledWith(user);
    // Both cookies live as long as the session; the access JWT inside
    // expires on its own after 15 minutes
    expect(res.cookie.mock.calls).toEqual(
      expect.arrayContaining([
        [
          'access_token',
          'access-token',
          expect.objectContaining({ httpOnly: true, maxAge: 604800000 }),
        ],
        [
          'refresh_token',
          'refresh-token',
          expect.objectContaining({ httpOnly: true, maxAge: 604800000 }),
        ],
      ]),
    );
    expect(result).toEqual({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });
  });

  it('demoLogin signs in as the chosen role and sets auth cookies', async () => {
    const res = makeResponse();
    authService.demoLogin.mockResolvedValue({
      access_token: 'demo-access',
      refresh_token: 'demo-refresh',
      user: { id: 'buyer-1', role: UserRole.USER },
    });

    const result = await controller.demoLogin(
      { role: 'buyer' },
      res as unknown as Response,
    );

    expect(authService.demoLogin).toHaveBeenCalledWith('buyer');
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'demo-access',
      expect.objectContaining({ httpOnly: true }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'demo-refresh',
      expect.objectContaining({ httpOnly: true }),
    );
    expect(result).toEqual({ user: { id: 'buyer-1', role: UserRole.USER } });
  });

  // The frontend proxies the API under its own origin, so the cookies are
  // first-party: Lax keeps them off cross-site form posts (CSRF)
  it('sets Secure, SameSite=Lax, httpOnly cookies in production', async () => {
    nodeEnv = 'production';
    const user = makeUser();
    const res = makeResponse();
    authService.login.mockResolvedValue({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });

    await controller.login(
      { user } as never,
      { email: user.email, password: 'Strong1!' } as LoginDto,
      res as unknown as Response,
    );

    for (const name of ['access_token', 'refresh_token']) {
      expect(res.cookie).toHaveBeenCalledWith(
        name,
        expect.any(String),
        expect.objectContaining({
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          path: '/',
        }),
      );
    }
  });

  it('register delegates to service and sets auth cookies', async () => {
    const user = makeUser();
    const res = makeResponse();
    const dto: RegisterDto = {
      email: user.email,
      password: 'Strong1!',
      name: user.name,
    };
    authService.register.mockResolvedValue({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });

    const result = await controller.register(dto, res as unknown as Response);

    expect(authService.register).toHaveBeenCalledWith(
      dto.email,
      dto.password,
      dto.name,
    );
    expect(res.cookie.mock.calls).toEqual(
      expect.arrayContaining([
        ['access_token', 'access-token', expect.any(Object)],
        ['refresh_token', 'refresh-token', expect.any(Object)],
      ]),
    );
    expect(result).toEqual({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
    });
  });

  it('refreshToken uses body token first and sets new access cookie', async () => {
    const res = makeResponse();
    const req = { headers: { cookie: 'refresh_token=from_cookie' } } as Request;
    const dto: RefreshTokenDto = { refresh_token: 'from_body' };
    authService.refreshToken.mockResolvedValue({ access_token: 'new-access' });

    const result = await controller.refreshToken(
      req,
      dto,
      res as unknown as Response,
    );

    expect(authService.refreshToken).toHaveBeenCalledWith('from_body');
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'new-access',
      expect.objectContaining({ httpOnly: true, maxAge: 604800000 }),
    );
    expect(result).toEqual({ message: 'Token refreshed' });
  });

  it('refreshToken falls back to refresh_token cookie when body token is missing', async () => {
    const res = makeResponse();
    const req = {
      headers: { cookie: 'other=1; refresh_token=encoded%20token; flag=1' },
    } as Request;
    authService.refreshToken.mockResolvedValue({ access_token: 'new-access' });

    await controller.refreshToken(req, {}, res as unknown as Response);

    expect(authService.refreshToken).toHaveBeenCalledWith('encoded token');
  });

  it('refreshToken throws when neither body token nor cookie token is present', async () => {
    const res = makeResponse();
    const req = { headers: {} } as Request;

    await expect(
      controller.refreshToken(
        req,
        {} as RefreshTokenDto,
        res as unknown as Response,
      ),
    ).rejects.toThrow(new UnauthorizedException('Refresh token is required'));
  });

  // The frontend calls logout after the access token may have expired, so it
  // must never sit behind the global JWT guard
  it('logout is public', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const { logout } = AuthController.prototype;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, logout)).toBe(true);
  });

  it('logout clears auth cookies and ends the session named by the refresh cookie', async () => {
    const req = {
      headers: { cookie: 'access_token=expired; refresh_token=from_cookie' },
    } as Request;
    const res = makeResponse();
    authService.logout.mockResolvedValue({
      message: 'Successfully logged out',
    });

    const result = await controller.logout(req, {}, res as unknown as Response);

    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.objectContaining({ maxAge: 0, httpOnly: true }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.objectContaining({ maxAge: 0, httpOnly: true }),
    );
    expect(authService.logout).toHaveBeenCalledWith('from_cookie');
    expect(result).toEqual({ message: 'Successfully logged out' });
  });

  it('logout prefers a refresh token posted in the body', async () => {
    const req = { headers: { cookie: 'refresh_token=from_cookie' } } as Request;
    const res = makeResponse();

    await controller.logout(
      req,
      { refresh_token: 'from_body' },
      res as unknown as Response,
    );

    expect(authService.logout).toHaveBeenCalledWith('from_body');
  });

  it('logout still clears cookies when no refresh token is presented', async () => {
    const req = { headers: {} } as Request;
    const res = makeResponse();

    await controller.logout(req, {}, res as unknown as Response);

    expect(res.clearCookie).toHaveBeenCalledTimes(2);
    expect(authService.logout).toHaveBeenCalledWith(null);
  });

  it('getProfile returns current user profile from UsersService', async () => {
    const user = makeUser();
    const req = { user } as Request & { user: User };
    usersService.getMe.mockResolvedValue({
      ...user,
      password: undefined,
    });

    await expect(controller.getProfile(req as never)).resolves.toEqual(
      expect.objectContaining({
        id: user.id,
        email: user.email,
      }),
    );
    expect(usersService.getMe).toHaveBeenCalledWith(user.id);
  });

  it('requestPasswordReset returns generic message and does not reveal user existence', async () => {
    authService.requestPasswordReset.mockResolvedValue(undefined);

    const result = await controller.requestPasswordReset({
      email: 'someone@test.com',
    });

    expect(authService.requestPasswordReset).toHaveBeenCalledWith(
      'someone@test.com',
    );
    expect(result).toEqual({
      message:
        'If an account exists with this email, a password reset link will be sent.',
    });
  });

  it('resetPassword delegates to service and returns success message', async () => {
    authService.resetPassword.mockResolvedValue(undefined);

    const result = await controller.resetPassword({
      email: 'user@test.com',
      token: 'token-123',
      newPassword: 'Strong1!',
    });

    expect(authService.resetPassword).toHaveBeenCalledWith(
      'user@test.com',
      'token-123',
      'Strong1!',
    );
    expect(result).toEqual({ message: 'Password has been reset successfully' });
  });

  describe('cookie lifetime', () => {
    const buildWith = (values: Record<string, string>) =>
      new AuthController(
        authService as unknown as AuthService,
        { get: (key: string) => values[key] } as unknown as ConfigService,
        usersService as unknown as UsersService,
      );
    const cookieMaxAges = async (controllerUnderTest: AuthController) => {
      const res = makeResponse();
      authService.refreshToken.mockResolvedValue({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
      });
      await controllerUnderTest.refreshToken(
        {} as Request,
        { refresh_token: 'refresh-token' } as RefreshTokenDto,
        res as unknown as Response,
      );
      return (
        res.cookie.mock.calls as [string, string, { maxAge: number }][]
      ).map(([, , options]) => options.maxAge);
    };

    it('defaults to 7 days when REFRESH_TOKEN_EXPIRES_IN is unset', async () => {
      await expect(cookieMaxAges(buildWith({}))).resolves.toEqual([
        7 * 24 * 60 * 60 * 1000,
        7 * 24 * 60 * 60 * 1000,
      ]);
    });

    // The old parser knew only s/m/h/d and silently fell back to 7 days,
    // so the cookie expired three weeks before the refresh token inside it
    it('follows longhand durations such as "30 days"', async () => {
      await expect(
        cookieMaxAges(buildWith({ REFRESH_TOKEN_EXPIRES_IN: '30 days' })),
      ).resolves.toEqual([30 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000]);
    });

    // jsonwebtoken reads a numeric string as milliseconds; the old parser
    // read it as seconds and made the cookie last 1000 times longer
    it('reads a bare number as milliseconds, like the JWT does', async () => {
      await expect(
        cookieMaxAges(buildWith({ REFRESH_TOKEN_EXPIRES_IN: '3600000' })),
      ).resolves.toEqual([3_600_000, 3_600_000]);
    });

    it('refuses to start with an unparseable lifetime', () => {
      expect(() => buildWith({ REFRESH_TOKEN_EXPIRES_IN: 'a week' })).toThrow(
        /^REFRESH_TOKEN_EXPIRES_IN must be a duration/,
      );
    });
  });
});
