import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// The public analytics procedures must refuse a caller who has neither access
// to the project nor an open share for it (the overview.* gap reported by a
// bug bounty researcher, 2026-12-08). Postgres, ClickHouse and Redis are
// mocked; the routers, procedures and middleware are the real ones.

const mocks = vi.hoisted(() => ({
  getProjectAccess: vi.fn(),
  findShare: vi.fn(),
  findReferences: vi.fn(),
  getActiveVisitorCount: vi.fn(),
  getSettingsForProject: vi.fn(),
}));

vi.mock('@openpanel/db', () => {
  const zProjectRange = z.object({
    projectId: z.string(),
    filters: z.array(z.any()),
    interval: z.string(),
    startDate: z.string().nullish(),
    endDate: z.string().nullish(),
  });
  return {
    db: {
      shareOverview: { findUnique: mocks.findShare },
      reference: { findMany: mocks.findReferences },
    },
    runWithAlsSession: (_id: unknown, fn: () => unknown) => fn(),
    InvalidPropertyNameError: class extends Error {},
    getProjectAccess: mocks.getProjectAccess,
    getOrganizationAccess: vi.fn(),
    getClientAccess: vi.fn(),
    eventBuffer: { getActiveVisitorCount: mocks.getActiveVisitorCount },
    getSettingsForProject: mocks.getSettingsForProject,
    getChartStartEndDate: () => ({
      startDate: '2026-12-01',
      endDate: '2026-12-08',
    }),
    getChartPrevStartEndDate: vi.fn(),
    getOrganizationSubscriptionChartEndDate: vi.fn(),
    overviewService: {},
    TABLE_NAMES: {},
    ch: {},
    clix: vi.fn(),
    zGetMetricsInput: zProjectRange,
    zGetTopPagesInput: zProjectRange,
    zGetTopGenericInput: zProjectRange.extend({ column: z.string() }),
  };
});
vi.mock('@openpanel/redis', () => ({ getRedisCache: vi.fn() }));
vi.mock('@openpanel/telemetry', () => ({
  withQueryContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

const { overviewRouter } = await import('./routers/overview');
const { referenceRouter } = await import('./routers/reference');

function ctx({
  userId = null,
  cookies = {},
}: { userId?: string | null; cookies?: Record<string, string> } = {}) {
  return {
    req: { log: { info: vi.fn() }, headers: {} },
    res: {},
    session: { userId, session: null },
    setCookie: vi.fn(),
    cookies,
  } as any;
}

const overview = (c = ctx()) => overviewRouter.createCaller(c);
const unauthorized = { code: 'UNAUTHORIZED' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProjectAccess.mockResolvedValue(false);
  mocks.findShare.mockResolvedValue(null);
  mocks.getActiveVisitorCount.mockResolvedValue(7);
  mocks.findReferences.mockResolvedValue([]);
  mocks.getSettingsForProject.mockResolvedValue({ timezone: 'UTC' });
});

describe('projectReadAccess', () => {
  it('refuses a signed-out caller when the project has no share', async () => {
    await expect(
      overview().liveVisitors({ projectId: 'dashreels' }),
    ).rejects.toMatchObject(unauthorized);
    expect(mocks.getActiveVisitorCount).not.toHaveBeenCalled();
  });

  it('refuses a signed-out caller when the share is not public', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: false,
      password: null,
    });
    await expect(
      overview().liveVisitors({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
  });

  it('lets a signed-out caller read a project with a public share', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: true,
      password: null,
    });
    await expect(
      overview().liveVisitors({ projectId: 'frameo' }),
    ).resolves.toBe(7);
  });

  it('needs the share sign-in cookie when the share has a password', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: true,
      password: 'hash',
    });
    await expect(
      overview().liveVisitors({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      overview(ctx({ cookies: { 'shared-overview-s1': '1' } })).liveVisitors({
        projectId: 'p',
      }),
    ).resolves.toBe(7);
  });

  it('lets a signed-in member through without looking up a share', async () => {
    mocks.getProjectAccess.mockResolvedValue(true);
    await expect(
      overview(ctx({ userId: 'u1' })).liveVisitors({ projectId: 'p' }),
    ).resolves.toBe(7);
    expect(mocks.getProjectAccess).toHaveBeenCalledWith({
      projectId: 'p',
      userId: 'u1',
    });
    expect(mocks.findShare).not.toHaveBeenCalled();
  });

  it('refuses a signed-in user without access when there is no share', async () => {
    await expect(
      overview(ctx({ userId: 'u2' })).liveVisitors({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
  });

  it('refuses before any query runs on each overview procedure', async () => {
    const range = {
      projectId: 'dashreels',
      filters: [],
      interval: 'day',
      range: '7d',
    } as const;
    const calls = [
      () => overview().liveData({ projectId: 'dashreels' }),
      () => overview().stats(range as any),
      () => overview().topPages({ ...range, mode: 'page' } as any),
      () => overview().topGeneric({ ...range, column: 'country' } as any),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject(unauthorized);
    }
    expect(mocks.getSettingsForProject).not.toHaveBeenCalled();
  });

  it('guards reference.getChartReferences', async () => {
    await expect(
      referenceRouter
        .createCaller(ctx())
        .getChartReferences({ projectId: 'dashreels', range: '7d' }),
    ).rejects.toMatchObject(unauthorized);
    expect(mocks.findReferences).not.toHaveBeenCalled();
  });
});
