import { beforeEach, describe, expect, it, vi } from 'vitest';

// Access checks on signed-in procedures: enforceAccess must check the same
// projectId / organizationId the procedure's input parser reads, and the
// report procedures must only return objects from projects the caller can
// access. Postgres is mocked; the routers and middleware are the real ones.

const mocks = vi.hoisted(() => ({
  getProjectAccess: vi.fn(),
  getOrganizationAccess: vi.fn(),
  getReportById: vi.fn(),
  getReportsByDashboardId: vi.fn(),
  findLayouts: vi.fn(),
  deleteLayouts: vi.fn(),
}));

vi.mock('@openpanel/db', () => ({
  db: {
    reportLayout: {
      findMany: mocks.findLayouts,
      deleteMany: mocks.deleteLayouts,
    },
  },
  runWithAlsSession: (_id: unknown, fn: () => unknown) => fn(),
  UnsafeQueryInputError: class extends Error {},
  getProjectAccess: mocks.getProjectAccess,
  getOrganizationAccess: mocks.getOrganizationAccess,
  getClientAccess: vi.fn(),
  getReportById: mocks.getReportById,
  getReportsByDashboardId: mocks.getReportsByDashboardId,
}));
vi.mock('@openpanel/redis', () => ({ getRedisCache: vi.fn() }));
vi.mock('@openpanel/telemetry', () => ({
  withQueryContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

const { z } = await import('zod');
const { createTRPCRouter, protectedProcedure } = await import('./trpc');
const { reportRouter } = await import('./routers/report');

const caller = <T extends { createCaller: (ctx: any) => any }>(router: T) =>
  router.createCaller({
    req: { log: { info: vi.fn() }, headers: {} },
    res: {},
    session: { userId: 'u1', session: null },
    setCookie: vi.fn(),
    cookies: {},
  } as any) as ReturnType<T['createCaller']>;

const testRouter = createTRPCRouter({
  project: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .query(({ input }) => input.projectId),
  organization: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .query(({ input }) => input.organizationId),
});

const unauthorized = { code: 'UNAUTHORIZED' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProjectAccess.mockImplementation(
    async ({ projectId }: { projectId: string }) => projectId === 'mine',
  );
  mocks.getOrganizationAccess.mockImplementation(
    async ({ organizationId }: { organizationId: string }) =>
      organizationId === 'mine',
  );
});

describe('enforceAccess', () => {
  it('checks a projectId the parser reads from an inherited property', async () => {
    const input = Object.create({ projectId: 'other' });
    await expect(caller(testRouter).project(input)).rejects.toMatchObject(
      unauthorized,
    );
    expect(mocks.getProjectAccess).toHaveBeenCalledWith({
      userId: 'u1',
      projectId: 'other',
    });
  });

  it('checks an organizationId the parser reads from an inherited property', async () => {
    const input = Object.create({ organizationId: 'other' });
    await expect(caller(testRouter).organization(input)).rejects.toMatchObject(
      unauthorized,
    );
  });

  it('allows a project the caller can access', async () => {
    await expect(
      caller(testRouter).project({ projectId: 'mine' }),
    ).resolves.toBe('mine');
  });
});

describe('report router', () => {
  it('get refuses a report from a project the caller cannot access', async () => {
    mocks.getReportById.mockResolvedValue({ id: 'r1', projectId: 'other' });
    await expect(
      caller(reportRouter).get({ reportId: 'r1' }),
    ).rejects.toMatchObject(unauthorized);
  });

  it('get returns a report from an accessible project', async () => {
    mocks.getReportById.mockResolvedValue({ id: 'r1', projectId: 'mine' });
    await expect(
      caller(reportRouter).get({ reportId: 'r1' }),
    ).resolves.toMatchObject({ id: 'r1' });
  });

  it('get returns null for an unknown report', async () => {
    mocks.getReportById.mockResolvedValue(null);
    await expect(
      caller(reportRouter).get({ reportId: 'nope' }),
    ).resolves.toBeNull();
  });

  it('list only reads reports of the checked project', async () => {
    mocks.getReportsByDashboardId.mockResolvedValue([]);
    await caller(reportRouter).list({ dashboardId: 'd1', projectId: 'mine' });
    expect(mocks.getReportsByDashboardId).toHaveBeenCalledWith('d1', 'mine');
  });

  it('getLayouts and resetLayout scope the dashboard to the checked project', async () => {
    mocks.findLayouts.mockResolvedValue([]);
    mocks.deleteLayouts.mockResolvedValue({ count: 0 });
    const input = { dashboardId: 'd1', projectId: 'mine' };
    await caller(reportRouter).getLayouts(input);
    await caller(reportRouter).resetLayout(input);
    const where = { report: { dashboardId: 'd1', projectId: 'mine' } };
    expect(mocks.findLayouts).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect(mocks.deleteLayouts).toHaveBeenCalledWith({ where });
  });
});
