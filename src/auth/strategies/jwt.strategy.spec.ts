import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { UserRole } from '../../users/entities/user/user.entity';
import { AccessTokenPayload } from '../interfaces/jwt-payload.interface';
import { JwtStrategy } from './jwt.strategy';

type JwtExtractorHost = {
  _jwtFromRequest?: (req: Request) => string | null;
  _secretOrKey?: string;
};

describe('JwtStrategy', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('throws when JWT_SECRET is not configured', () => {
    const configService = {
      get: jest.fn().mockReturnValue(undefined),
    } as unknown as ConfigService;

    expect(() => new JwtStrategy(configService)).toThrow(
      'JWT_SECRET is not defined in the configuration',
    );
  });

  it('configures strategy with JWT secret', () => {
    const configServiceMock = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    };

    const strategy = new JwtStrategy(
      configServiceMock as unknown as ConfigService,
    );
    const internal = strategy as unknown as JwtExtractorHost;

    expect(configServiceMock.get).toHaveBeenCalledWith('JWT_SECRET');
    expect(typeof internal._jwtFromRequest).toBe('function');
  });

  it('extracts token from bearer auth header', () => {
    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    } as unknown as ConfigService;
    const strategy = new JwtStrategy(configService);
    const extractor = (strategy as unknown as JwtExtractorHost)._jwtFromRequest;
    const req = {
      headers: {
        authorization: 'Bearer bearer-token',
      },
    } as Request;

    const token = extractor?.(req);
    expect(token).toBe('bearer-token');
  });

  it('extracts token from access_token cookie when auth header is absent', () => {
    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    } as unknown as ConfigService;
    const strategy = new JwtStrategy(configService);
    const extractor = (strategy as unknown as JwtExtractorHost)._jwtFromRequest;
    const req = {
      headers: {
        cookie: 'foo=1; access_token=cookie%20token; bar=2',
      },
    } as Request;

    const token = extractor?.(req);
    expect(token).toBe('cookie token');
  });

  it('returns null when neither auth header nor cookie token exists', () => {
    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    } as unknown as ConfigService;
    const strategy = new JwtStrategy(configService);
    const extractor = (strategy as unknown as JwtExtractorHost)._jwtFromRequest;
    const req = { headers: {} } as Request;

    const token = extractor?.(req);
    expect(token).toBeNull();
  });

  it('maps payload to request user shape in validate', async () => {
    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    } as unknown as ConfigService;
    const strategy = new JwtStrategy(configService);

    const result = await strategy.validate({
      sub: 'user-1',
      email: 'user@test.com',
      role: UserRole.ADMIN,
      name: 'Admin',
      tokenType: 'access',
      iat: 123,
    });

    expect(result).toEqual({
      id: 'user-1',
      email: 'user@test.com',
      role: UserRole.ADMIN,
      name: 'Admin',
    });
  });

  // If the two secrets are ever shared again, the signature alone would let
  // a refresh token through, so the claim is what keeps it out
  it('rejects a refresh token presented as an access token', async () => {
    const configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'JWT_SECRET') return 'jwt-secret';
        return undefined;
      }),
    } as unknown as ConfigService;
    const strategy = new JwtStrategy(configService);

    await expect(
      strategy.validate({
        sub: 'user-1',
        email: 'user@test.com',
        tokenType: 'refresh',
        iat: 123,
      } as unknown as AccessTokenPayload),
    ).rejects.toThrow(UnauthorizedException);
  });
});
