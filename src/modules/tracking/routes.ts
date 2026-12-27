import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { EventBus, GeoStore, TicketStore } from '../../infra/interface.js';
import { createAuthGuard, extractBearerToken, JwtService } from '../../lib/auth.js';
import { Errors } from '../../lib/errors.js';
import type { AuthPrincipal, TrackingEvent } from '../../types/domain.js';
import { canViewOrder } from '../orders/routes.js';
import { estimateOrderEta } from './eta.js';

export interface TrackingModuleDeps {
  config: AppConfig;
  store: DataStore;
  geo: GeoStore;
  bus: EventBus;
  tickets: TicketStore;
  jwt: JwtService;
}

function formatSse(event: TrackingEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export async function registerTrackingRoutes(
  app: FastifyInstance,
  deps: TrackingModuleDeps
): Promise<void> {
  const { config, store, geo, bus, tickets, jwt } = deps;

  // Issue a short-lived, single-use opaque ticket for browser EventSource SSE connections
  // instead of putting long-lived JWTs in query strings.
  app.post(
    '/api/orders/:id/track-ticket',
    { preHandler: createAuthGuard(jwt) },
    async (req, reply) => {
      const principal = req.principal!;
      const { id } = req.params as { id: string };
      const order = await store.getOrderById(id);
      if (!order) {
        throw Errors.notFound('Order not found');
      }

      const allowed = await canViewOrder(principal, order, store);
      if (!allowed) {
        throw Errors.forbidden('You do not have permission to track this order');
      }

      const ttlSeconds = Math.max(10, Math.min(300, config.TRACKING_TICKET_TTL_SECONDS));
      const { ticket, expires_at } = await tickets.issue(
        {
          order_id: order.id,
          user_id: principal.sub,
          role: principal.role,
          restaurant_id: principal.restaurant_id,
          rider_id: principal.rider_id,
          created_at: new Date().toISOString(),
        },
        ttlSeconds
      );

      await store.recordAuditLog({
        action: 'tracking.ticket_issued',
        actor_id: principal.sub,
        actor_role: principal.role,
        target_type: 'order',
        target_id: order.id,
        metadata: { ttl_seconds: ttlSeconds, expires_at },
        request_id: req.id,
        ip: req.ip,
      });

      return reply.code(201).send({
        ticket,
        expires_at,
        ttl_seconds: ttlSeconds,
        track_url: `/api/orders/${order.id}/track?ticket=${encodeURIComponent(ticket)}`,
      });
    }
  );

  app.get('/api/orders/:id/track', async (req, reply) => {
    const { id } = req.params as { id: string };
    const query = (req.query ?? {}) as Record<string, unknown>;

    // Explicitly reject JWTs passed in query strings
    if (typeof query.token === 'string' && query.token.trim().length > 0) {
      throw Errors.unauthorized(
        'JWTs are not accepted in query strings. Use Authorization Bearer header or obtain a short-lived ticket via POST /api/orders/:id/track-ticket'
      );
    }

    let principal: AuthPrincipal;
    const bearer = extractBearerToken(req, false);
    if (bearer) {
      principal = await jwt.verify(bearer);
    } else if (typeof query.ticket === 'string' && query.ticket.trim().length > 0) {
      const payload = await tickets.consume(query.ticket.trim());
      if (!payload) {
        throw Errors.unauthorized('Invalid, expired, or already-used tracking ticket');
      }
      if (payload.order_id !== id) {
        throw Errors.forbidden('Tracking ticket is not valid for this order');
      }
      principal = {
        sub: payload.user_id,
        role: payload.role,
        name: '',
        restaurant_id: payload.restaurant_id,
        rider_id: payload.rider_id,
      };
    } else {
      throw Errors.unauthorized(
        'Missing authentication. Provide Bearer token header or ?ticket=<tracking-ticket>'
      );
    }

    const order = await store.getOrderById(id);
    if (!order) {
      throw Errors.notFound('Order not found');
    }

    const allowed = await canViewOrder(principal, order, store);
    if (!allowed) {
      throw Errors.forbidden('You do not have permission to track this order');
    }

    const restaurant = await store.getRestaurantById(order.restaurant_id);
    const riderLocation = order.rider_id ? await geo.getRiderLocation(order.rider_id) : null;
    const eta = estimateOrderEta(order, riderLocation, {
      prepSeconds: restaurant?.avg_prep_seconds,
    });

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.flushHeaders?.();

    const snapshot: TrackingEvent = {
      type: 'snapshot',
      order_id: order.id,
      timestamp: new Date().toISOString(),
      data: {
        id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: order.total,
        refund_amount: order.refund_amount,
        cancellation_fee: order.cancellation_fee,
        rider_id: order.rider_id,
        rider_location: riderLocation,
        pickup_location: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff_location: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        eta_seconds: eta.eta_seconds,
        eta_at: eta.eta_at,
        distance_remaining_km: eta.distance_remaining_km,
        phase: eta.phase,
        batch_id: order.batch_id,
        surge_multiplier: order.surge_multiplier,
        restaurant_avg_prep_seconds: restaurant?.avg_prep_seconds ?? null,
      },
    };
    raw.write(formatSse(snapshot));

    let closed = false;
    const unsubscribe = await bus.subscribeOrder(order.id, (event) => {
      if (closed || raw.destroyed || raw.writableEnded) return;
      raw.write(formatSse(event));
    });

    const heartbeat = setInterval(() => {
      if (closed || raw.destroyed || raw.writableEnded) return;
      raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15_000);
    heartbeat.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      void unsubscribe();
    };

    req.raw.on('close', cleanup);
    raw.on('close', cleanup);
    raw.on('error', cleanup);
  });
}
