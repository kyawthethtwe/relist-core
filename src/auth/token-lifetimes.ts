import { ConfigService } from '@nestjs/config';
import * as ms from 'ms';

// Used when the variable is unset or blank. Passing the missing value on as
// `expiresIn: undefined` overrode JwtModule's default and made jsonwebtoken
// throw, so every login and refresh answered 500.
export const DEFAULT_ACCESS_TOKEN_EXPIRES_IN = '15m';
export const DEFAULT_REFRESH_TOKEN_EXPIRES_IN = '7d';

export interface TokenLifetimes {
  accessTokenMs: number;
  refreshTokenMs: number;
}

/**
 * Reads a token lifetime the way jsonwebtoken reads an `expiresIn` string:
 * through the `ms` package. A bare number is therefore milliseconds ('60000'
 * is one minute, not 60000 seconds), and '30 days', '1w' or '2.5h' all work.
 * Throws on anything jsonwebtoken couldn't use, so a typo stops the boot
 * instead of failing every login.
 */
export function parseTokenLifetime(name: string, value: string): number {
  const trimmed = value.trim();
  const parsed = trimmed ? ms(trimmed) : undefined;
  if (parsed === undefined || !Number.isFinite(parsed)) {
    throw new Error(
      `${name} must be a duration such as '15m', '7d' or '30 days' (got '${value}')`,
    );
  }
  // JWT expiry is counted in whole seconds, so anything shorter makes tokens
  // that are already expired when issued. It is almost always a lifetime
  // meant in seconds, which ms reads as milliseconds.
  if (parsed < 1000) {
    throw new Error(
      `${name} is '${value}', which is ${parsed} ms. Numbers without a unit are milliseconds; add one, e.g. '15m'.`,
    );
  }
  return parsed;
}

// The one source for both lifetimes. The JWTs, the cookie maxAge and the
// refresh-token cache TTL all derive from these numbers, so they can't drift
// apart the way two hand-rolled parsers once did.
export function resolveTokenLifetimes(config: ConfigService): TokenLifetimes {
  const read = (name: string, fallback: string): number => {
    const raw = config.get<string>(name);
    const value = raw?.trim() ? raw : fallback;
    return parseTokenLifetime(name, value);
  };

  return {
    accessTokenMs: read('JWT_EXPIRES_IN', DEFAULT_ACCESS_TOKEN_EXPIRES_IN),
    refreshTokenMs: read(
      'REFRESH_TOKEN_EXPIRES_IN',
      DEFAULT_REFRESH_TOKEN_EXPIRES_IN,
    ),
  };
}

// jsonwebtoken takes a number as seconds. Handing it the parsed number, not
// the raw string, keeps the token's exp on exactly the value the cookie and
// cache use.
export function toJwtExpiresIn(lifetimeMs: number): number {
  return Math.floor(lifetimeMs / 1000);
}
