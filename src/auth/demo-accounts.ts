// The seeded accounts behind one-click demo sign-in (POST /auth/demo-login).
// They are created by src/seeds/dev.seed.ts; keep the two lists in step.
export const DEMO_ACCOUNTS = {
  buyer: 'buyer@revibe.dev',
  seller: 'seller1@revibe.dev',
  admin: 'admin@revibe.dev',
} as const;

export type DemoRole = keyof typeof DEMO_ACCOUNTS;

export const DEMO_ROLES = Object.keys(DEMO_ACCOUNTS) as DemoRole[];
