import * as controller from '@/controllers/misc.controller';
import { activateRateLimiter } from '@/utils/rate-limiter';
import type { FastifyPluginCallback } from 'fastify';

const miscRouter: FastifyPluginCallback = async (fastify) => {
  // These routes need no login. /favicon asks third-party icon services on the
  // caller's behalf, and one dashboard page loads a few dozen icons at once.
  // Keyed on the client address the ingress writes into X-Real-IP (it
  // overwrites any value the caller sends). The default key prefers the
  // caller-set openpanel-client-id header, and request.ip is the ingress pod.
  await activateRateLimiter({
    fastify,
    max: 100,
    timeWindow: '10 seconds',
    keyGenerator: (req) => {
      const realIp = req.headers['x-real-ip'];
      return (typeof realIp === 'string' && realIp) || req.ip;
    },
  });

  fastify.route({
    method: 'POST',
    url: '/ping',
    handler: controller.ping,
  });

  fastify.route({
    method: 'GET',
    url: '/stats',
    handler: controller.stats,
  });

  fastify.route({
    method: 'GET',
    url: '/favicon',
    handler: controller.getFavicon,
  });

  fastify.route({
    method: 'GET',
    url: '/geo',
    handler: controller.getGeo,
  });
};

export default miscRouter;
