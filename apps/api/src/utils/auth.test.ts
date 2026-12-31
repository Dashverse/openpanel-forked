import { beforeEach, describe, expect, it, vi } from 'vitest';

// Revenue events need a client secret that verifies, the same check the
// secret path of validateSdkRequest uses.

const mocks = vi.hoisted(() => ({
  getClientByIdCached: vi.fn(),
  verifyPassword: vi.fn(),
}));

vi.mock('@openpanel/db', () => ({
  ClientType: { write: 'write' },
  getClientByIdCached: mocks.getClientByIdCached,
}));
vi.mock('@openpanel/common/server', () => ({
  verifyPassword: mocks.verifyPassword,
}));
vi.mock('@openpanel/redis', () => ({
  getCache: (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
}));

const { validateSdkRequest } = await import('./auth');

const clientId = '11111111-2222-4333-8444-555555555555';

function client(overrides: Record<string, unknown> = {}) {
  return {
    id: clientId,
    secret: 'stored-hash',
    ignoreCorsAndSecret: false,
    project: {
      filters: [],
      cors: ['app.example.com'],
      allowUnsafeRevenueTracking: false,
    },
    ...overrides,
  };
}

function request({
  secret,
  revenue,
  origin = 'https://app.example.com',
}: { secret?: string; revenue?: number; origin?: string }) {
  return {
    clientIp: '127.0.0.1',
    headers: {
      'openpanel-client-id': clientId,
      ...(secret ? { 'openpanel-client-secret': secret } : {}),
      origin,
    },
    body: {
      type: 'track',
      payload: {
        name: 'purchase',
        properties: revenue === undefined ? {} : { __revenue: revenue },
      },
    },
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClientByIdCached.mockResolvedValue(client());
  mocks.verifyPassword.mockImplementation(
    async (secret: string) => secret === 'right',
  );
});

describe('validateSdkRequest revenue guard', () => {
  it('accepts ordinary events from an allowed origin without a secret', async () => {
    await expect(validateSdkRequest(request({}))).resolves.toMatchObject({
      id: clientId,
    });
  });

  it('refuses revenue without a secret', async () => {
    await expect(validateSdkRequest(request({ revenue: 10 }))).rejects.toThrow(
      /Revenue tracking/,
    );
  });

  it('refuses revenue with a secret that does not verify', async () => {
    await expect(
      validateSdkRequest(request({ revenue: 10, secret: 'wrong' })),
    ).rejects.toThrow(/Revenue tracking/);
  });

  it('accepts revenue with a valid secret', async () => {
    await expect(
      validateSdkRequest(request({ revenue: 10, secret: 'right' })),
    ).resolves.toMatchObject({ id: clientId });
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('refuses revenue when the client has no secret', async () => {
    mocks.getClientByIdCached.mockResolvedValue(client({ secret: null }));
    await expect(
      validateSdkRequest(request({ revenue: 10, secret: 'right' })),
    ).rejects.toThrow(/Revenue tracking/);
  });

  it('accepts revenue without a secret when the project allows it', async () => {
    mocks.getClientByIdCached.mockResolvedValue(
      client({
        project: {
          filters: [],
          cors: ['app.example.com'],
          allowUnsafeRevenueTracking: true,
        },
      }),
    );
    await expect(
      validateSdkRequest(request({ revenue: 10 })),
    ).resolves.toMatchObject({ id: clientId });
  });

  it('still accepts a valid secret from a disallowed origin', async () => {
    await expect(
      validateSdkRequest(
        request({ secret: 'right', origin: 'https://other.example.com' }),
      ),
    ).resolves.toMatchObject({ id: clientId });
  });

  it('refuses a wrong secret from a disallowed origin', async () => {
    await expect(
      validateSdkRequest(
        request({ secret: 'wrong', origin: 'https://other.example.com' }),
      ),
    ).rejects.toThrow(/Invalid cors or secret/);
  });
});
