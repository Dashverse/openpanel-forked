import { TRPCError, initTRPC } from '@trpc/server';
import type { CreateFastifyContextOptions } from '@trpc/server/adapters/fastify';
import { has } from 'ramda';
import superjson from 'superjson';
import { ZodError } from 'zod';

import { COOKIE_OPTIONS, type SessionValidationResult } from '@openpanel/auth';
import { UnsafeQueryInputError, db, runWithAlsSession } from '@openpanel/db';
import { getRedisCache } from '@openpanel/redis';
import { withQueryContext } from '@openpanel/telemetry';
import type { ISetCookie } from '@openpanel/validation';
import {
  createTrpcRedisLimiter,
  defaultFingerPrint,
} from '@trpc-limiter/redis';
import { getOrganizationAccess, getProjectAccess } from './access';
import { TRPCAccessError } from './errors';

export const rateLimitMiddleware = ({
  max,
  windowMs,
}: {
  max: number;
  windowMs: number;
}) =>
  createTrpcRedisLimiter<typeof t>({
    fingerprint: (ctx) => defaultFingerPrint(ctx.req),
    message: (hitInfo) =>
      `Too many requests, please try again later. ${hitInfo}`,
    max,
    windowMs,
    redisClient: getRedisCache(),
  });

export async function createContext({ req, res }: CreateFastifyContextOptions) {
  const cookies = (req as any).cookies as Record<string, string | undefined>;
  const setCookie: ISetCookie = (key, value, options) => {
    // @ts-ignore
    res.setCookie(key, value, {
      maxAge: options.maxAge,
      ...COOKIE_OPTIONS,
    });
  };

  if (process.env.NODE_ENV !== 'production') {
    await new Promise((res) =>
      setTimeout(() => res(1), Math.min(Math.random() * 500, 200)),
    );
  }

  return {
    req,
    res,
    session: (req as any).session as SessionValidationResult,
    // we do not get types for `setCookie` from fastify
    // so define it here and be safe in routers
    setCookie,
    cookies,
  };
}
export type Context = Awaited<ReturnType<typeof createContext>>;

const t = initTRPC.context<Context>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    };
  },
});

const enforceUserIsAuthed = t.middleware(async ({ ctx, next }) => {
  if (!ctx.session?.userId) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Not authenticated' });
  }

  try {
    return next({
      ctx: {
        session: { ...ctx.session },
      },
    });
  } catch (error) {
    console.error('Failes to get user', error);
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Failed to get user',
    });
  }
});

// Whether the input parser will see `key`. Zod reads inherited properties
// too, so match its lookup (`in`) rather than an own-property check.
function inputHas<K extends string>(
  key: K,
  input: unknown,
): input is Record<K, unknown> {
  return typeof input === 'object' && input !== null && key in input;
}

// Only used on protected routes
const enforceAccess = t.middleware(async ({ ctx, next, type, getRawInput }) => {
  const sessionId = ctx.session?.session?.id ?? null;
  return runWithAlsSession(sessionId, async () => {
    const rawInput = await getRawInput();
    if (type === 'mutation' && process.env.DEMO_USER_ID) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You are not allowed to do this in demo mode',
      });
    }

    if (inputHas('projectId', rawInput)) {
      const access = await getProjectAccess({
        userId: ctx.session.userId!,
        projectId: rawInput.projectId as string,
      });

      if (!access) {
        throw TRPCAccessError('You do not have access to this project');
      }
    }

    if (inputHas('organizationId', rawInput)) {
      const access = await getOrganizationAccess({
        userId: ctx.session.userId!,
        organizationId: rawInput.organizationId as string,
      });

      if (!access) {
        throw TRPCAccessError('You do not have access to this organization');
      }
    }

    return next();
  });
});

export const createTRPCRouter = t.router;

const loggerMiddleware = t.middleware(
  async ({ ctx, next, getRawInput, path, input, type }) => {
    const rawInput = await getRawInput();
    // Only log mutations
    if (type === 'mutation') {
      ctx.req.log.info('TRPC mutation', {
        path,
        rawInput,
        input,
        userId: ctx.session?.userId,
        organizationId: has('organizationId', rawInput)
          ? rawInput.organizationId
          : undefined,
        projectId: has('projectId', rawInput) ? rawInput.projectId : undefined,
      });
    }
    return next();
  },
);

const sessionScopeMiddleware = t.middleware(async ({ ctx, next }) => {
  const sessionId = ctx.session?.session?.id ?? null;
  return runWithAlsSession(sessionId, async () => {
    return next();
  });
});

// Stamps OTel query context on every procedure call so every downstream
// ClickHouse query's log_comment carries endpoint / project / user / org
// / chart_type. Fed into system.query_log by CH and scraped into SigNoz,
// where each field becomes a one-click dashboard filter. Runs LATE in
// the middleware chain (after auth + access) so we only stamp what's
// actually been authorized. chart_type is derived from the procedure
// path (`chart.funnel`, `chart.linear`, ...) — the router segment before
// the dot is 'chart', and the segment after is the chart type. Non-chart
// procedures leave chart_type unset.
const queryContextMiddleware = t.middleware(
  async ({ ctx, next, path, getRawInput }) => {
    const rawInput = await getRawInput();
    const projectId = has('projectId', rawInput)
      ? String(rawInput.projectId)
      : undefined;
    // `chart.<type>` — the type segment; skip for non-chart procedures.
    const chartType = path.startsWith('chart.') ? path.slice(6) : undefined;
    return withQueryContext(
      {
        endpoint: path,
        chart_type: chartType,
        project_id: projectId,
        user_id: ctx.session?.userId ?? undefined,
      },
      () => next(),
    );
  },
);

// tRPC turns any error it does not know into a 500. A name or date the SQL
// builders refuse is the caller's mistake, so answer it with a 400.
const badInputMiddleware = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.cause instanceof UnsafeQueryInputError) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: result.error.cause.message,
      cause: result.error.cause,
    });
  }
  return result;
});

export const publicProcedure = t.procedure
  .use(badInputMiddleware)
  .use(loggerMiddleware)
  .use(sessionScopeMiddleware)
  .use(queryContextMiddleware);
export const protectedProcedure = t.procedure
  .use(badInputMiddleware)
  .use(enforceUserIsAuthed)
  .use(enforceAccess)
  .use(loggerMiddleware)
  .use(sessionScopeMiddleware)
  .use(queryContextMiddleware);

// For public procedures that read one project's analytics. They are public
// only so the signed-out share page (/share/overview/$shareId) can call them;
// everyone else needs access to the project. A signed-out caller is let in
// only when the project's share is public and, if it has a password, the
// share's sign-in cookie is set — the same gate the share page shows.
// Use it after .input() and BEFORE any cache middleware: a cache hit
// short-circuits everything after it.
export const projectReadAccess = t.middleware(async ({ ctx, input, next }) => {
  const projectId = (input as { projectId: string }).projectId;
  const userId = ctx.session?.userId;
  if (userId && (await getProjectAccess({ projectId, userId }))) {
    return next();
  }

  const share = await db.shareOverview.findUnique({
    where: { projectId },
    select: { id: true, public: true, password: true },
  });
  const shareOpen =
    !!share?.public &&
    (!share.password || !!ctx.cookies?.[`shared-overview-${share.id}`]);
  if (!shareOpen) {
    throw TRPCAccessError('You do not have access to this project');
  }

  return next();
});

const middlewareMarker = 'middlewareMarker' as 'middlewareMarker' & {
  __brand: 'middlewareMarker';
};

export const cacheMiddleware = (
  cbOrTtl: number | ((input: any, opts: { path: string }) => number),
  options?: {
    // Build the cache key from a normalized view of the raw input — e.g. strip
    // presentational/volatile fields (layout, id, name, …) so they don't bloat
    // the key or spawn new entries on every UI change. Defaults to the full
    // raw input.
    keyInput?: (rawInput: any) => unknown;
  },
) =>
  t.middleware(async ({ ctx, next, path, type, getRawInput, input }) => {
    const ttl =
      typeof cbOrTtl === 'function' ? cbOrTtl(input, { path }) : cbOrTtl;
    if (!ttl) {
      return next();
    }
    const rawInput = await getRawInput();
    if (type !== 'query') {
      return next();
    }
    const keySource = options?.keyInput ? options.keyInput(rawInput) : rawInput;
    let key = `trpc:${path}:`;
    if (keySource) {
      key += JSON.stringify(keySource).replace(/\"/g, "'");
    }

    // A client "Reload" sends this header to force fresh data. We skip the
    // cache READ but still recompute and write below, so the refreshed value
    // repopulates the cache for every other viewer of the same query.
    // Gated on an authenticated session: otherwise an anonymous caller on a
    // public procedure (chart.chart via a shared dashboard) could spam this
    // header to force fresh ClickHouse recomputes and bypass the cache (DoS).
    const skipCacheRead =
      !!ctx.session?.userId &&
      (ctx.req as any)?.headers?.['x-op-skip-cache'] === '1';

    // Cache reads are on in production; locally set ENABLE_TRPC_CACHE=1 to test
    // the cache path in dev (writes happen regardless).
    const cacheReadEnabled =
      process.env.NODE_ENV === 'production' ||
      process.env.ENABLE_TRPC_CACHE === '1';

    if (!skipCacheRead && cacheReadEnabled) {
      const cache = await getRedisCache().getJson(key);
      if (cache) {
        return {
          ok: true,
          data: cache,
          ctx,
          marker: middlewareMarker,
        };
      }
    }
    const result = await next();

    // @ts-expect-error
    const data = result.data;
    if (data && typeof data === 'object') {
      // Stamp when this data was actually computed (i.e. fetched from
      // ClickHouse). It's written INTO the cached payload, so a later cache HIT
      // still reports the original compute time — not when the client read it.
      // Clients use this for an honest "last updated" indicator. We shallow-copy
      // rather than mutate tRPC's internal result object; arrays can't carry the
      // field so they're cached as-is.
      const stamped = Array.isArray(data)
        ? data
        : { ...data, __computedAt: Date.now() };
      getRedisCache().setJson(key, ttl, stamped);
      return { ...result, data: stamped };
    }
    return result;
  });
