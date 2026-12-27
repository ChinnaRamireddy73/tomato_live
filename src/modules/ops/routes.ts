import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { EventBus, GeoStore } from '../../infra/interface.js';
import { createAuthGuard, JwtService } from '../../lib/auth.js';
import { SurgeService } from '../dispatch/surge.js';
import type { DispatchWorker } from '../dispatch/worker.js';
import { classifyOrderDelay } from '../support/tools.js';

export interface HttpMetricsCounters {
  requests_total: number;
  errors_5xx_total: number;
  errors_4xx_total: number;
}

export interface OpsModuleDeps {
  config: AppConfig;
  store: DataStore;
  geo: GeoStore;
  bus: EventBus;
  jwt: JwtService;
  surge: SurgeService;
  worker: DispatchWorker;
  httpMetrics: HttpMetricsCounters;
}

export async function registerOpsRoutes(app: FastifyInstance, deps: OpsModuleDeps): Promise<void> {
  const { config, store, geo, bus, jwt, surge, worker, httpMetrics } = deps;

  app.get('/health/live', async (_req, reply) => {
    return reply.send({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/health/ready', async (_req, reply) => {
    const [dbHealth, redisHealth, metrics] = await Promise.all([
      store.ping(),
      geo.ping(),
      store.getOpsMetrics(),
    ]);
    const workerHealth = worker.getHealth();
    const queueHealthy = metrics.oldest_pending_job_age_seconds < 300;
    const ready =
      dbHealth.ok &&
      redisHealth.ok &&
      workerHealth.healthy &&
      metrics.double_assigned_orders === 0 &&
      metrics.capacity_violations === 0;

    return reply.code(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'degraded',
      checks: {
        database: { mode: store.mode, ...dbHealth },
        redis: {
          mode: config.REDIS_URL && !config.USE_IN_MEMORY ? 'redis' : 'memory',
          ...redisHealth,
        },
        queue: {
          ok: queueHealthy,
          pending_dispatch_jobs: metrics.pending_dispatch_jobs,
          oldest_pending_job_age_seconds: metrics.oldest_pending_job_age_seconds,
        },
        worker: workerHealth,
        invariants: {
          ok: metrics.double_assigned_orders === 0 && metrics.capacity_violations === 0,
          double_assigned_orders: metrics.double_assigned_orders,
          capacity_violations: metrics.capacity_violations,
        },
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/health', async (_req, reply) => {
    const [dbHealth, redisHealth, metrics] = await Promise.all([
      store.ping(),
      geo.ping(),
      store.getOpsMetrics(),
    ]);
    const workerHealth = worker.getHealth();
    return reply.send({
      status: dbHealth.ok && redisHealth.ok ? 'ok' : 'degraded',
      store_mode: store.mode,
      active_sse_connections: bus.getActiveSubscriberCount(),
      online_riders: metrics.online_riders,
      pending_dispatch_jobs: metrics.pending_dispatch_jobs,
      oldest_pending_job_age_seconds: metrics.oldest_pending_job_age_seconds,
      double_assigned_orders: metrics.double_assigned_orders,
      capacity_violations: metrics.capacity_violations,
      worker_running: workerHealth.running,
      eval_hooks_enabled: config.ENABLE_EVAL_HOOKS,
      timestamp: new Date().toISOString(),
    });
  });

  // Prometheus text exposition format (or JSON when ?format=json)
  app.get('/metrics', async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const [dbHealth, redisHealth, metrics] = await Promise.all([
      store.ping(),
      geo.ping(),
      store.getOpsMetrics(),
    ]);
    const workerHealth = worker.getHealth();

    if (query.format === 'json') {
      return reply.send({
        http: httpMetrics,
        database_up: dbHealth.ok ? 1 : 0,
        redis_up: redisHealth.ok ? 1 : 0,
        worker_healthy: workerHealth.healthy ? 1 : 0,
        worker_jobs_processed_total: workerHealth.jobs_processed_total,
        active_sse_connections: bus.getActiveSubscriberCount(),
        ...metrics,
      });
    }

    const lines = [
      '# HELP tomato_http_requests_total Total HTTP requests received',
      '# TYPE tomato_http_requests_total counter',
      `tomato_http_requests_total ${httpMetrics.requests_total}`,
      '# HELP tomato_http_errors_4xx_total Total 4xx HTTP responses',
      '# TYPE tomato_http_errors_4xx_total counter',
      `tomato_http_errors_4xx_total ${httpMetrics.errors_4xx_total}`,
      '# HELP tomato_http_errors_5xx_total Total 5xx HTTP responses',
      '# TYPE tomato_http_errors_5xx_total counter',
      `tomato_http_errors_5xx_total ${httpMetrics.errors_5xx_total}`,
      '# HELP tomato_database_up Database health status (1=up, 0=down)',
      '# TYPE tomato_database_up gauge',
      `tomato_database_up ${dbHealth.ok ? 1 : 0}`,
      '# HELP tomato_redis_up Redis/geo store health status (1=up, 0=down)',
      '# TYPE tomato_redis_up gauge',
      `tomato_redis_up ${redisHealth.ok ? 1 : 0}`,
      '# HELP tomato_worker_healthy Dispatch worker health (1=healthy, 0=stale)',
      '# TYPE tomato_worker_healthy gauge',
      `tomato_worker_healthy ${workerHealth.healthy ? 1 : 0}`,
      '# HELP tomato_worker_jobs_processed_total Dispatch jobs processed by worker',
      '# TYPE tomato_worker_jobs_processed_total counter',
      `tomato_worker_jobs_processed_total ${workerHealth.jobs_processed_total}`,
      '# HELP tomato_online_riders Currently online riders',
      '# TYPE tomato_online_riders gauge',
      `tomato_online_riders ${metrics.online_riders}`,
      '# HELP tomato_pending_dispatch_jobs Pending dispatch queue depth',
      '# TYPE tomato_pending_dispatch_jobs gauge',
      `tomato_pending_dispatch_jobs ${metrics.pending_dispatch_jobs}`,
      '# HELP tomato_oldest_pending_job_age_seconds Age of oldest pending dispatch job',
      '# TYPE tomato_oldest_pending_job_age_seconds gauge',
      `tomato_oldest_pending_job_age_seconds ${metrics.oldest_pending_job_age_seconds}`,
      '# HELP tomato_pending_offers Pending dispatch offers',
      '# TYPE tomato_pending_offers gauge',
      `tomato_pending_offers ${metrics.pending_offers}`,
      '# HELP tomato_active_sse_connections Active SSE tracking subscribers',
      '# TYPE tomato_active_sse_connections gauge',
      `tomato_active_sse_connections ${bus.getActiveSubscriberCount()}`,
      '# HELP tomato_double_assigned_orders Critical invariant: orders assigned to multiple riders',
      '# TYPE tomato_double_assigned_orders gauge',
      `tomato_double_assigned_orders ${metrics.double_assigned_orders}`,
      '# HELP tomato_capacity_violations Critical invariant: riders exceeding capacity',
      '# TYPE tomato_capacity_violations gauge',
      `tomato_capacity_violations ${metrics.capacity_violations}`,
      '# HELP tomato_batched_orders Orders currently sharing a batched route',
      '# TYPE tomato_batched_orders gauge',
      `tomato_batched_orders ${metrics.batched_orders}`,
    ];

    for (const [status, count] of Object.entries(metrics.orders_by_status)) {
      lines.push(`tomato_orders_by_status{status="${status}"} ${count}`);
    }

    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`);
  });

  app.get(
    '/api/ops/metrics',
    { preHandler: createAuthGuard(jwt, { roles: ['admin'] }) },
    async (_req, reply) => {
      const metrics = await store.getOpsMetrics();
      return reply.send({
        ...metrics,
        http: httpMetrics,
        worker: worker.getHealth(),
        active_sse_connections: bus.getActiveSubscriberCount(),
        timestamp: new Date().toISOString(),
      });
    }
  );

  app.get(
    '/api/ops/audit-logs',
    { preHandler: createAuthGuard(jwt, { roles: ['admin'] }) },
    async (req, reply) => {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const logs = await store.listAuditLogs({
        action: typeof q.action === 'string' && q.action ? q.action : undefined,
        target_id: typeof q.target_id === 'string' && q.target_id ? q.target_id : undefined,
        limit: q.limit ? Number(q.limit) : 100,
      });
      return reply.send({ audit_logs: logs, count: logs.length });
    }
  );

  app.get(
    '/api/ops/surge',
    { preHandler: createAuthGuard(jwt, { roles: ['admin', 'restaurant', 'rider'] }) },
    async (_req, reply) => {
      const zones = await surge.getAllZones();
      return reply.send({
        enabled: config.SURGE_ENABLED,
        zones,
        timestamp: new Date().toISOString(),
      });
    }
  );

  app.get(
    '/api/ops/delays',
    { preHandler: createAuthGuard(jwt, { roles: ['admin'] }) },
    async (_req, reply) => {
      const activeOrders = await store.listOrders({
        statuses: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'],
        limit: 500,
      });

      const byCategory: Record<string, number> = {};
      const items = await Promise.all(
        activeOrders.map(async (order) => {
          const [riderLoc, offers] = await Promise.all([
            order.rider_id ? geo.getRiderLocation(order.rider_id) : Promise.resolve(null),
            store.getOffersForOrder(order.id),
          ]);
          const classification = classifyOrderDelay({
            order,
            riderLocation: riderLoc,
            offers,
            offlineSeconds: config.RIDER_OFFLINE_SECONDS,
          });
          byCategory[classification.category] = (byCategory[classification.category] ?? 0) + 1;
          return {
            order_id: order.id,
            status: order.status,
            category: classification.category,
            severity: classification.severity,
            evidence: classification.evidence,
            ops_recommendation: classification.ops_recommendation,
          };
        })
      );

      return reply.send({
        total_active_orders: activeOrders.length,
        by_category: byCategory,
        orders: items,
        timestamp: new Date().toISOString(),
      });
    }
  );
}
