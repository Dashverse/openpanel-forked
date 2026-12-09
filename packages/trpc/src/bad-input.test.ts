import { describe, expect, it, vi } from 'vitest';

// A name the SQL builders refuse must reach the caller as 400 BAD_REQUEST,
// while any other thrown error stays a 500. The procedures and middleware are
// the real ones; only their database and telemetry imports are stubbed.

vi.mock('@openpanel/db', async () => ({
  InvalidPropertyNameError: (
    await import('../../db/src/services/property-name')
  ).InvalidPropertyNameError,
  db: {},
  runWithAlsSession: (_id: unknown, fn: () => unknown) => fn(),
  getProjectAccess: vi.fn(),
  getOrganizationAccess: vi.fn(),
  getClientAccess: vi.fn(),
}));
vi.mock('@openpanel/redis', () => ({ getRedisCache: vi.fn() }));
vi.mock('@openpanel/telemetry', () => ({
  withQueryContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

const { assertSafePropertyName } = await import(
  '../../db/src/services/property-name'
);
const { createTRPCRouter, protectedProcedure, publicProcedure } = await import(
  './trpc'
);

const router = createTRPCRouter({
  publicBadName: publicProcedure.query(() =>
    assertSafePropertyName('path) OR (1'),
  ),
  protectedBadName: protectedProcedure.query(() =>
    assertSafePropertyName('properties.a`b'),
  ),
  publicCrash: publicProcedure.query(() => {
    throw new Error('ClickHouse is down');
  }),
});

const caller = router.createCaller({
  req: { log: { info: vi.fn() }, headers: {} },
  res: {},
  session: { userId: 'u1', session: null },
  setCookie: vi.fn(),
  cookies: {},
} as any);

describe('badInputMiddleware', () => {
  it('answers a refused name on a public procedure with BAD_REQUEST', async () => {
    await expect(caller.publicBadName()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/^Invalid property name/),
    });
  });

  it('answers a refused name on a protected procedure with BAD_REQUEST', async () => {
    await expect(caller.protectedBadName()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('leaves any other error a 500', async () => {
    await expect(caller.publicCrash()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });
});
