import {
  FAVICON_PROVIDERS,
  fetchProviderIcon,
  hostnameFromInput,
} from '@/utils/favicon';
import { logger } from '@/utils/logger';
import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  DEFAULT_IP_HEADER_ORDER,
  getClientIpFromHeaders,
} from '@openpanel/common/server/get-client-ip';
import { TABLE_NAMES, ch, chQuery, formatClickhouseDate } from '@openpanel/db';
import { type GeoLocation, getGeoLocation } from '@openpanel/geo';
import { getCache, getRedisCache } from '@openpanel/redis';

interface GetFaviconParams {
  url: string;
}

const TTL_SECONDS = 60 * 60 * 24; // 24h
const CACHED_CACHE_CONTROL = 'public, max-age=604800, immutable'; // 7d
const FRESH_CACHE_CONTROL = 'public, max-age=3600, immutable'; // 1h

// v4 is keyed by hostname. Older keys were keyed by the caller's URL and could
// hold bytes the caller chose, so they are abandoned (they expire on their own).
function createCacheKey(hostname: string): string {
  return `favicon:v4:${hostname}`;
}

async function getFromCacheBinary(
  key: string,
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const redis = getRedisCache();
  const [bufferBase64, contentType] = await Promise.all([
    redis.get(key),
    redis.get(`${key}:ctype`),
  ]);

  if (!bufferBase64 || !contentType) return null;
  return { buffer: Buffer.from(bufferBase64, 'base64'), contentType };
}

async function setToCacheBinary(
  key: string,
  buffer: Buffer,
  contentType: string,
): Promise<void> {
  const redis = getRedisCache();
  await Promise.all([
    redis.set(key, buffer.toString('base64'), 'EX', TTL_SECONDS),
    redis.set(`${key}:ctype`, contentType, 'EX', TTL_SECONDS),
  ]);
}

// 1x1 fully transparent RGBA PNG: the dashboard's icons have no error state,
// so a miss renders as nothing rather than a broken image or a black square.
const FALLBACK_IMAGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64',
);

function sendImage(
  reply: FastifyReply,
  buffer: Buffer,
  contentType: string,
  cacheControl: string,
) {
  reply.header('Content-Type', contentType);
  reply.header('Cache-Control', cacheControl);
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
  return reply.send(buffer);
}

/** `GET /misc/favicon?url=`: the site's icon as the icon services have it. */
export async function getFavicon(
  request: FastifyRequest<{
    Querystring: GetFaviconParams;
  }>,
  reply: FastifyReply,
) {
  const hostname = hostnameFromInput(request.query.url);
  if (!hostname) {
    return sendImage(reply, FALLBACK_IMAGE, 'image/png', FRESH_CACHE_CONTROL);
  }

  // The cache is an optimisation: a Redis failure must not fail the lookup.
  const cacheKey = createCacheKey(hostname);
  const cached = await getFromCacheBinary(cacheKey).catch(() => null);
  if (cached) {
    return sendImage(
      reply,
      cached.buffer,
      cached.contentType,
      CACHED_CACHE_CONTROL,
    );
  }

  for (const provider of FAVICON_PROVIDERS) {
    const icon = await fetchProviderIcon(provider(hostname)).catch(
      (error: unknown) => {
        logger.warn('Icon service fetch failed', {
          hostname,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      },
    );
    if (icon) {
      await setToCacheBinary(cacheKey, icon.buffer, icon.contentType).catch(
        () => undefined,
      );
      return sendImage(
        reply,
        icon.buffer,
        icon.contentType,
        FRESH_CACHE_CONTROL,
      );
    }
  }

  return sendImage(reply, FALLBACK_IMAGE, 'image/png', FRESH_CACHE_CONTROL);
}

export async function ping(
  request: FastifyRequest<{
    Body: {
      domain: string;
      count: number;
    };
  }>,
  reply: FastifyReply,
) {
  try {
    await ch.insert({
      table: TABLE_NAMES.self_hosting,
      values: [
        {
          domain: request.body.domain,
          count: request.body.count,
          created_at: formatClickhouseDate(new Date(), true),
        },
      ],
      format: 'JSONEachRow',
    });
    reply.status(200).send({
      message: 'Success',
      count: request.body.count,
      domain: request.body.domain,
    });
  } catch (error) {
    request.log.error('Failed to insert ping', {
      error,
    });
    reply.status(500).send({
      error: 'Failed to insert ping',
    });
  }
}

export async function stats(request: FastifyRequest, reply: FastifyReply) {
  const res = await getCache('api:stats', 60 * 60, async () => {
    const projects = await chQuery<{ project_id: string; count: number }>(
      `SELECT project_id, count(*) as count from ${TABLE_NAMES.events} GROUP by project_id order by count()`,
    );
    const last24h = await chQuery<{ count: number }>(
      `SELECT count(*) as count from ${TABLE_NAMES.events} WHERE created_at > now() - interval '24 hours'`,
    );
    return { projects, last24hCount: last24h[0]?.count || 0 };
  });

  reply.status(200).send({
    projectsCount: res.projects.length,
    eventsCount: res.projects.reduce((acc, { count }) => acc + count, 0),
    eventsLast24hCount: res.last24hCount,
  });
}

export async function getGeo(request: FastifyRequest, reply: FastifyReply) {
  const { ip, header } = getClientIpFromHeaders(request.headers);
  const others = await Promise.all(
    DEFAULT_IP_HEADER_ORDER.map(async (header) => {
      const { ip } = getClientIpFromHeaders(request.headers, header);
      return {
        header,
        ip,
        geo: await getGeoLocation(ip),
      };
    }),
  );

  if (!ip) {
    return reply.status(400).send('Bad Request');
  }
  const geo = await getGeoLocation(ip);
  return reply.status(200).send({
    selected: {
      geo,
      ip,
      header,
    },
    ...others.reduce(
      (acc, other) => {
        acc[other.header] = other;
        return acc;
      },
      {} as Record<string, { ip: string; header: string; geo: GeoLocation }>,
    ),
  });
}
