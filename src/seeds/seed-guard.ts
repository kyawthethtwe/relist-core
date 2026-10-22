const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// Shaped like process.env, which is what the seed passes in
export interface SeedEnv {
  [name: string]: string | undefined;
  NODE_ENV?: string;
  DATABASE_URL?: string;
  SEED_PASSWORD?: string;
  SEED_ALLOW_REMOTE_DB?: string;
}

// The seed creates an admin account and resets the demo accounts' passwords
// and roles. Pointed at production it would hand out admin access with a
// known password, so it refuses unless the target is clearly a development
// database and the password was chosen for this run.
export function assertSafeToSeed(env: SeedEnv): {
  password: string;
  databaseHost: string;
} {
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed: NODE_ENV is production.');
  }

  const password = env.SEED_PASSWORD;
  if (!password || password.length < 8) {
    throw new Error(
      'Set SEED_PASSWORD (at least 8 characters) for the demo accounts; there is no default password.',
    );
  }

  if (!env.DATABASE_URL) {
    throw new Error('Refusing to seed: DATABASE_URL is not set.');
  }
  let databaseHost: string;
  try {
    databaseHost = new URL(env.DATABASE_URL).hostname;
  } catch {
    throw new Error('Refusing to seed: DATABASE_URL is not a valid URL.');
  }

  if (
    !LOCAL_DB_HOSTS.has(databaseHost) &&
    env.SEED_ALLOW_REMOTE_DB !== 'true'
  ) {
    throw new Error(
      `Refusing to seed the remote database at ${databaseHost}. ` +
        'If it is a disposable development database, set SEED_ALLOW_REMOTE_DB=true.',
    );
  }

  return { password, databaseHost };
}
