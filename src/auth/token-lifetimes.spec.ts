import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  parseTokenLifetime,
  resolveTokenLifetimes,
  toJwtExpiresIn,
} from './token-lifetimes';

const configWith = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

const DAY = 24 * 60 * 60 * 1000;

describe('parseTokenLifetime', () => {
  it.each([
    ['15m', 15 * 60 * 1000],
    ['7d', 7 * DAY],
    ['12h', 12 * 60 * 60 * 1000],
    // The old parsers only knew one-letter s/m/h/d and fell back to 7 days
    ['30 days', 30 * DAY],
    ['1w', 7 * DAY],
    ['2.5h', 2.5 * 60 * 60 * 1000],
    ['1y', 365.25 * DAY],
    [' 15m ', 15 * 60 * 1000],
  ])('reads %p as %p ms', (value, expected) => {
    expect(parseTokenLifetime('X', value)).toBe(expected);
  });

  // jsonwebtoken hands a numeric string to ms, which reads it as
  // milliseconds; the old parsers read it as seconds, so the cookie outlived
  // the token by a factor of 1000
  it('reads a bare number as milliseconds', () => {
    expect(parseTokenLifetime('X', '604800000')).toBe(7 * DAY);
    expect(parseTokenLifetime('X', '3600')).toBe(3600);
  });

  it.each(['', '   ', 'forever', '7 fortnights', '1d2h', 'NaN'])(
    'rejects %p',
    (value) => {
      expect(() =>
        parseTokenLifetime('REFRESH_TOKEN_EXPIRES_IN', value),
      ).toThrow(
        `REFRESH_TOKEN_EXPIRES_IN must be a duration such as '15m', '7d' or '30 days' (got '${value}')`,
      );
    },
  );

  it('rejects lifetimes under a second, which make tokens born expired', () => {
    expect(() => parseTokenLifetime('JWT_EXPIRES_IN', '900')).toThrow(
      "JWT_EXPIRES_IN is '900', which is 900 ms. Numbers without a unit are milliseconds; add one, e.g. '15m'.",
    );
    expect(() => parseTokenLifetime('JWT_EXPIRES_IN', '-5m')).toThrow(
      /JWT_EXPIRES_IN is '-5m'/,
    );
    expect(() => parseTokenLifetime('JWT_EXPIRES_IN', '0')).toThrow(
      /which is 0 ms/,
    );
  });
});

describe('resolveTokenLifetimes', () => {
  it('defaults to 15m / 7d when the variables are unset', () => {
    expect(resolveTokenLifetimes(configWith({}))).toEqual({
      accessTokenMs: 15 * 60 * 1000,
      refreshTokenMs: 7 * DAY,
    });
  });

  it('treats blank values as unset', () => {
    expect(
      resolveTokenLifetimes(
        configWith({ JWT_EXPIRES_IN: '', REFRESH_TOKEN_EXPIRES_IN: '  ' }),
      ),
    ).toEqual({ accessTokenMs: 15 * 60 * 1000, refreshTokenMs: 7 * DAY });
  });

  it('uses configured values', () => {
    expect(
      resolveTokenLifetimes(
        configWith({
          JWT_EXPIRES_IN: '5m',
          REFRESH_TOKEN_EXPIRES_IN: '30 days',
        }),
      ),
    ).toEqual({ accessTokenMs: 5 * 60 * 1000, refreshTokenMs: 30 * DAY });
  });

  it('names the variable that is wrong', () => {
    expect(() =>
      resolveTokenLifetimes(configWith({ REFRESH_TOKEN_EXPIRES_IN: '7 dayz' })),
    ).toThrow(/^REFRESH_TOKEN_EXPIRES_IN must be a duration/);
  });
});

describe('toJwtExpiresIn', () => {
  // Checked against jsonwebtoken itself: the number we hand it must produce
  // the same exp as the raw string would have
  it.each(['15m', '7d', '30 days', '1w', '90061000'])(
    'gives a token the same exp as jsonwebtoken reading %p',
    (value) => {
      const jwt = new JwtService({ secret: 'secret' });
      const iat = 1_700_000_000;
      const fromString = jwt.decode<{ exp: number }>(
        jwt.sign({ iat }, { expiresIn: value as unknown as number }),
      ).exp;
      const fromParsed = jwt.decode<{ exp: number }>(
        jwt.sign(
          { iat },
          { expiresIn: toJwtExpiresIn(parseTokenLifetime('X', value)) },
        ),
      ).exp;
      expect(fromParsed).toBe(fromString);
    },
  );
});
