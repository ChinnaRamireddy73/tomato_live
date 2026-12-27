import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { parseCorsOrigins, parseTrustProxy, type AppConfig } from './config.js';
import type { DataStore } from './db/interface.js';
import { MemoryDataStore } from './db/memory-store.js';
import { PostgresDataStore } from './db/postgres-store.js';
import type { EventBus, GeoStore, RateLimiter, TicketStore } from './infra/interface.js';
import {
  MemoryEventBus,
  MemoryGeoStore,
  MemoryRateLimiter,
  MemoryTicketStore,
} from './infra/memory-infra.js';
import {
  RedisEventBus,
  RedisGeoStore,
  RedisRateLimiter,
  RedisTicketStore,
} from './infra/redis-infra.js';
import { JwtService } from './lib/auth.js';
import { AppError, formatErrorEnvelope } from './lib/errors.js';
import { bootstrapAdminUser, registerAuthRoutes } from './modules/auth/routes.js';
import { SurgeService } from './modules/dispatch/surge.js';
import { DispatchWorker } from './modules/dispatch/worker.js';
import { registerEvalRoutes } from './modules/eval/routes.js';
import { registerOpsRoutes, type HttpMetricsCounters } from './modules/ops/routes.js';
import { registerOrderRoutes } from './modules/orders/routes.js';
import { registerPaymentRoutes } from './modules/payments/routes.js';
import { registerRiderRoutes } from './modules/riders/routes.js';
import { SupportAiService, type ExternalSynthesizer } from './modules/support/ai-service.js';
import { registerSupportRoutes } from './modules/support/routes.js';
import { registerTrackingRoutes } from './modules/tracking/routes.js';
import { openApiSpec } from './openapi/spec.js';
import { seedDemoData } from './demo-data.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface TomatoAppContext {
  app: FastifyInstance;
  config: AppConfig;
  store: DataStore;
  geo: GeoStore;
  bus: EventBus;
  tickets: TicketStore;
  rateLimiter: RateLimiter;
  jwt: JwtService;
  surge: SurgeService;
  worker: DispatchWorker;
  close(): Promise<void>;
}

export async function createTomatoApp(
  config: AppConfig,
  options: {
    startWorker?: boolean;
    customStore?: DataStore;
    externalSynthesizer?: ExternalSynthesizer;
  } = {}
): Promise<TomatoAppContext> {
  const app = Fastify({
    logger:
      config.NODE_ENV === 'test'
        ? false
        : {
            level: config.LOG_LEVEL,
          },
    trustProxy: parseTrustProxy(config.TRUST_PROXY),
  });

  app.get('/', async (_req, reply) => {
    const storefrontHtml = await readFile(new URL('./web/index.html', import.meta.url), 'utf8');
    return reply.type('text/html; charset=utf-8').send(storefrontHtml);
  });

  // Wire infrastructure (Postgres + Redis for production; Memory for zero-dep local/test runs)
  const useMemory = config.USE_IN_MEMORY || (!config.DATABASE_URL && config.NODE_ENV === 'test');
  let store: DataStore;
  let geo: GeoStore;
  let bus: EventBus;
  let tickets: TicketStore;
  let rateLimiter: RateLimiter;
  const redisClients: Redis[] = [];

  if (options.customStore) {
    store = options.customStore;
  } else if (!useMemory && config.DATABASE_URL) {
    store = new PostgresDataStore(config.DATABASE_URL);
  } else {
    store = new MemoryDataStore();
  }
  await store.init();
  await bootstrapAdminUser(config, store);
  if (config.NODE_ENV === 'development') {
    await seedDemoData(config, store);
  }

  if (!useMemory && config.REDIS_URL) {
    const cmdRedis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
    const subRedis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
    redisClients.push(cmdRedis, subRedis);
    geo = new RedisGeoStore(cmdRedis);
    bus = new RedisEventBus(cmdRedis, subRedis);
    tickets = new RedisTicketStore(cmdRedis);
    rateLimiter = new RedisRateLimiter(cmdRedis);
  } else {
    geo = new MemoryGeoStore();
    bus = new MemoryEventBus();
    tickets = new MemoryTicketStore();
    rateLimiter = new MemoryRateLimiter();
  }

  const jwt = new JwtService(config.JWT_SECRET, config.JWT_EXPIRES_IN);
  const surge = new SurgeService(store, geo, config.RIDER_OFFLINE_SECONDS, config.SURGE_ENABLED);
  const supportAi = new SupportAiService(config, store, geo, options.externalSynthesizer);
  const worker = new DispatchWorker(config, store, geo, bus, surge, app.log);
  const httpMetrics: HttpMetricsCounters = {
    requests_total: 0,
    errors_4xx_total: 0,
    errors_5xx_total: 0,
  };

  // HTTP metrics hook
  app.addHook('onResponse', async (_req, reply) => {
    httpMetrics.requests_total++;
    if (reply.statusCode >= 500) httpMetrics.errors_5xx_total++;
    else if (reply.statusCode >= 400) httpMetrics.errors_4xx_total++;
  });

  // Allow empty request bodies on POST endpoints with Content-Type: application/json
  // and preserve exact rawBody string for HMAC-SHA256 payment webhook verification.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const str = typeof body === 'string' ? body : body.toString('utf8');
    req.rawBody = str;
    if (str.trim().length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Restricted CORS using explicit allowlist (deny cross-origin in production by default)
  const corsOrigin = parseCorsOrigins(config.CORS_ORIGINS, config.NODE_ENV);
  await app.register(cors, {
    origin: corsOrigin,
    credentials: corsOrigin !== false,
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  });

  // OpenAPI 3.0 docs at /docs (and /docs/json)
  await app.register(swagger, {
    mode: 'static',
    specification: {
      document: openApiSpec as unknown as import('@fastify/swagger').StaticDocumentSpec['document'],
    },
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Consistent error handler across the entire API
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send(formatErrorEnvelope(err.code, err.message, req.id, err.details));
    }

    const fastifyErr = err as {
      statusCode?: number;
      code?: string;
      message?: string;
      validation?: unknown;
    };
    if (fastifyErr?.validation || fastifyErr?.statusCode === 400) {
      return reply
        .code(400)
        .send(
          formatErrorEnvelope('VALIDATION_ERROR', fastifyErr.message || 'Invalid request', req.id)
        );
    }

    if (fastifyErr?.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply
        .code(fastifyErr.statusCode)
        .send(
          formatErrorEnvelope(
            fastifyErr.code || 'REQUEST_ERROR',
            fastifyErr.message || 'Request failed',
            req.id
          )
        );
    }

    req.log.error({ err }, 'Unhandled internal error');
    return reply
      .code(500)
      .send(formatErrorEnvelope('INTERNAL_ERROR', 'An unexpected error occurred', req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .code(404)
      .send(formatErrorEnvelope('NOT_FOUND', `Route ${req.method} ${req.url} not found`, req.id));
  });

  // Bonus: Sliding-window rate limiting middleware
  if (config.RATE_LIMIT_ENABLED) {
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0];
      if (
        path === '/health' ||
        path === '/health/live' ||
        path === '/health/ready' ||
        path === '/metrics' ||
        path.startsWith('/docs') ||
        path === '/api/payments/webhook' ||
        path === '/api/eval/actors'
      ) {
        return;
      }

      let limit = config.RATE_LIMIT_DEFAULT_MAX;
      let bucket = 'default';
      if (path.endsWith('/location')) {
        limit = config.RATE_LIMIT_LOCATION_MAX;
        bucket = 'location';
      } else if (path.startsWith('/api/auth/')) {
        limit = config.RATE_LIMIT_AUTH_MAX;
        bucket = 'auth';
      } else if (path.startsWith('/api/support/')) {
        limit = config.RATE_LIMIT_SUPPORT_MAX;
        bucket = 'support';
      }

      const key = `${bucket}:${req.ip}`;
      const result = await rateLimiter.consume(key, limit, config.RATE_LIMIT_WINDOW_SECONDS);
      reply.header('X-RateLimit-Limit', String(result.limit));
      reply.header('X-RateLimit-Remaining', String(result.remaining));
      reply.header('X-RateLimit-Reset', String(result.reset_at_epoch_seconds));

      if (!result.allowed) {
        return reply
          .code(429)
          .send(
            formatErrorEnvelope(
              'RATE_LIMIT_EXCEEDED',
              `Rate limit exceeded (${result.limit} requests per ${config.RATE_LIMIT_WINDOW_SECONDS}s)`,
              req.id,
              { bucket, retry_after_seconds: config.RATE_LIMIT_WINDOW_SECONDS }
            )
          );
      }
    });
  }

  // Register all route modules
  await registerAuthRoutes(app, { config, store, jwt });
  await registerOrderRoutes(app, { config, store, geo, bus, jwt, surge });
  await registerRiderRoutes(app, { config, store, geo, bus, jwt });
  await registerPaymentRoutes(app, { config, store, geo, bus });
  await registerTrackingRoutes(app, { config, store, geo, bus, tickets, jwt });
  await registerSupportRoutes(app, { store, jwt, supportAi });
  await registerEvalRoutes(app, { config, store, jwt });
  await registerOpsRoutes(app, { config, store, geo, bus, jwt, surge, worker, httpMetrics });

  if (options.startWorker !== false) {
    await worker.start();
  }

  const close = async () => {
    await worker.stop();
    await app.close();
    await bus.close();
    await geo.close();
    await tickets.close();
    await rateLimiter.close();
    await store.close();
    for (const c of redisClients) {
      c.disconnect();
    }
  };

  return { app, config, store, geo, bus, tickets, rateLimiter, jwt, surge, worker, close };
}
