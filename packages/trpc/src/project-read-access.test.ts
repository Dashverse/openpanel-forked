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
    UnsafeQueryInputError: class extends Error {},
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

process.env.COOKIE_SECRET = 'test-cookie-secret';

const { overviewRouter } = await import('./routers/overview');
const { referenceRouter } = await import('./routers/reference');
const { eventRouter } = await import('./routers/event');
const { shareRouter } = await import('./routers/share');
const { createShareAccessToken } = await import('./share-access');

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

  it('needs a valid share sign-in cookie when the share has a password', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: true,
      password: 'hash',
    });
    const cookie = createShareAccessToken({ id: 's1', password: 'hash' });
    await expect(
      overview().liveVisitors({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
    for (const value of ['1', `${cookie}x`, cookie.split('.')[1]!]) {
      await expect(
        overview(
          ctx({ cookies: { 'shared-overview-s1': value } }),
        ).liveVisitors({ projectId: 'p' }),
      ).rejects.toMatchObject(unauthorized);
    }
    await expect(
      overview(ctx({ cookies: { 'shared-overview-s1': cookie } })).liveVisitors(
        { projectId: 'p' },
      ),
    ).resolves.toBe(7);
  });

  it('rejects a share cookie issued before the password changed', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: true,
      password: 'new-hash',
    });
    const cookie = createShareAccessToken({ id: 's1', password: 'old-hash' });
    await expect(
      overview(ctx({ cookies: { 'shared-overview-s1': cookie } })).liveVisitors(
        { projectId: 'p' },
      ),
    ).rejects.toMatchObject(unauthorized);
  });

  it('rejects an expired share cookie', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: true,
      password: 'hash',
    });
    const cookie = createShareAccessToken(
      { id: 's1', password: 'hash' },
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    );
    await expect(
      overview(ctx({ cookies: { 'shared-overview-s1': cookie } })).liveVisitors(
        { projectId: 'p' },
      ),
    ).rejects.toMatchObject(unauthorized);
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

describe('event.bots', () => {
  it('refuses a signed-out caller when the share is not public', async () => {
    mocks.findShare.mockResolvedValue({
      id: 's1',
      public: false,
      password: null,
    });
    await expect(
      eventRouter.createCaller(ctx()).bots({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
  });
});

describe('share.overview', () => {
  const row = {
    id: 's1',
    projectId: 'p',
    organizationId: 'o',
    public: true,
    password: 'hash',
    organization: { name: 'Org' },
    project: { name: 'Project' },
  };

  it('never returns the password hash', async () => {
    mocks.findShare.mockResolvedValue(row);
    const result = await shareRouter
      .createCaller(ctx())
      .overview({ shareId: 's1' });
    expect(result).not.toHaveProperty('password');
    expect(result).toMatchObject({ hasPassword: true, hasAccess: false });
  });

  it('reports access only for a valid sign-in cookie', async () => {
    mocks.findShare.mockResolvedValue(row);
    const cookie = createShareAccessToken({ id: 's1', password: 'hash' });
    const result = await shareRouter
      .createCaller(ctx({ cookies: { 'shared-overview-s1': cookie } }))
      .overview({ shareId: 's1' });
    expect(result).toMatchObject({ hasAccess: true });
  });

  it('hides a share that is not public', async () => {
    mocks.findShare.mockResolvedValue({ ...row, public: false });
    await expect(
      shareRouter.createCaller(ctx()).overview({ shareId: 's1' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('needs project access to look a share up by project', async () => {
    mocks.findShare.mockResolvedValue(row);
    await expect(
      shareRouter.createCaller(ctx()).overview({ projectId: 'p' }),
    ).rejects.toMatchObject(unauthorized);
    expect(mocks.findShare).not.toHaveBeenCalled();

    mocks.getProjectAccess.mockResolvedValue(true);
    await expect(
      shareRouter
        .createCaller(ctx({ userId: 'u1' }))
        .overview({ projectId: 'p' }),
    ).resolves.toMatchObject({ id: 's1', hasPassword: true });
  });
});
