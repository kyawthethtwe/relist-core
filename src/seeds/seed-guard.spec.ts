import { assertSafeToSeed, SeedEnv } from './seed-guard';

describe('assertSafeToSeed', () => {
  const local: SeedEnv = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgres://revibe:secret@localhost:5432/revibe',
    SEED_PASSWORD: 'DemoPass123!',
  };
  const remoteUrl =
    'postgresql://postgres.abc:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres';

  it('allows a local database with an explicit password', () => {
    expect(assertSafeToSeed(local)).toEqual({
      password: 'DemoPass123!',
      databaseHost: 'localhost',
    });
  });

  it('refuses to run in production, whatever the database', () => {
    expect(() =>
      assertSafeToSeed({ ...local, NODE_ENV: 'production' }),
    ).toThrow(/NODE_ENV is production/);
  });

  it('has no default password', () => {
    expect(() =>
      assertSafeToSeed({ ...local, SEED_PASSWORD: undefined }),
    ).toThrow(/SEED_PASSWORD/);
    expect(() =>
      assertSafeToSeed({ ...local, SEED_PASSWORD: 'short' }),
    ).toThrow(/SEED_PASSWORD/);
  });

  it('refuses a remote database unless explicitly allowed', () => {
    expect(() =>
      assertSafeToSeed({ ...local, DATABASE_URL: remoteUrl }),
    ).toThrow(/remote database at aws-0-ap-southeast-1\.pooler\.supabase\.com/);

    expect(
      assertSafeToSeed({
        ...local,
        DATABASE_URL: remoteUrl,
        SEED_ALLOW_REMOTE_DB: 'true',
      }).databaseHost,
    ).toBe('aws-0-ap-southeast-1.pooler.supabase.com');
  });

  it('refuses when the database URL is missing or unreadable', () => {
    expect(() =>
      assertSafeToSeed({ ...local, DATABASE_URL: undefined }),
    ).toThrow(/DATABASE_URL is not set/);
    expect(() =>
      assertSafeToSeed({ ...local, DATABASE_URL: 'not a url' }),
    ).toThrow(/not a valid URL/);
  });
});
