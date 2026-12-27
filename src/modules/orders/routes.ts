import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { EventBus, GeoStore } from '../../infra/interface.js';
import { createAuthGuard, JwtService } from '../../lib/auth.js';
import { Errors } from '../../lib/errors.js';
import { offsetLatLng, round2 } from '../../lib/geo.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  parseOrThrow,
  refundOrderSchema,
  updateOrderStatusSchema,
  updateRestaurantSchema,
} from '../../lib/schemas.js';
import type { AuthPrincipal, OrderRecord } from '../../types/domain.js';
import { SurgeService } from '../dispatch/surge.js';
import { estimateOrderEta } from '../tracking/eta.js';

export interface OrderModuleDeps {
  config: AppConfig;
  store: DataStore;
  geo: GeoStore;
  bus: EventBus;
  jwt: JwtService;
  surge: SurgeService;
}

export async function canViewOrder(
  principal: AuthPrincipal,
  order: OrderRecord,
  store: DataStore
): Promise<boolean> {
  if (principal.role === 'admin') return true;
  if (principal.role === 'customer' && order.customer_id === principal.sub) return true;
  if (principal.role === 'rider') {
    const riderId = principal.rider_id ?? (await store.getRiderByUserId(principal.sub))?.id;
    if (riderId && order.rider_id === riderId) return true;
  }
  if (principal.role === 'restaurant') {
    const restaurantId =
      principal.restaurant_id ?? (await store.getRestaurantByOwnerId(principal.sub))?.id;
    if (restaurantId && order.restaurant_id === restaurantId) return true;
  }
  return false;
}

export async function registerOrderRoutes(
  app: FastifyInstance,
  deps: OrderModuleDeps
): Promise<void> {
  const { config, store, geo, bus, jwt, surge } = deps;

  app.get('/api/restaurants', async (_req, reply) => {
    const restaurants = await store.listRestaurants();
    return reply.send({
      restaurants: restaurants.map((restaurant) => ({
        id: restaurant.id,
        name: restaurant.name,
        lat: restaurant.lat,
        lng: restaurant.lng,
        avg_prep_seconds: restaurant.avg_prep_seconds,
      })),
    });
  });

  app.post(
    '/api/orders',
    { preHandler: createAuthGuard(jwt, { roles: ['customer', 'admin'] }) },
    async (req, reply) => {
      const principal = req.principal!;
      const body = parseOrThrow(createOrderSchema, req.body);

      const rawIdempotencyKey = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof rawIdempotencyKey === 'string' && rawIdempotencyKey.trim().length > 0
          ? rawIdempotencyKey.trim()
          : null;

      if (!idempotencyKey) {
        throw Errors.validation('Idempotency-Key header is required when creating an order');
      }

      const restaurant = await store.getRestaurantById(body.restaurant_id);
      if (!restaurant) {
        throw Errors.notFound('Restaurant not found', { restaurant_id: body.restaurant_id });
      }

      const pickup = body.pickup_location ?? { lat: restaurant.lat, lng: restaurant.lng };
      const dropoff =
        body.dropoff_location ??
        (body.dropoff_lat !== undefined && body.dropoff_lng !== undefined
          ? { lat: body.dropoff_lat, lng: body.dropoff_lng }
          : offsetLatLng(pickup, 1200, 900));

      const items = body.items ?? [
        {
          name: 'Order Total',
          quantity: 1,
          unit_price: round2(body.total ?? 100),
        },
      ];

      if (!body.items && body.total === undefined) {
        throw Errors.validation('Provide either items[] or total');
      }

      const subtotal = round2(
        body.items
          ? body.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0)
          : (body.total as number)
      );

      const surgeInfo = await surge.getSurgeForLocation(pickup);
      const surgeMultiplier = surgeInfo.surge_multiplier;
      const total = round2(subtotal * surgeMultiplier);

      // Hash canonical request payload so reusing an Idempotency-Key with a different payload returns 409
      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            restaurant_id: body.restaurant_id,
            items,
            subtotal,
            pickup,
            dropoff,
          })
        )
        .digest('hex');

      const dummyForEta: OrderRecord = {
        id: 'pending',
        customer_id: principal.sub,
        restaurant_id: restaurant.id,
        rider_id: null,
        status: 'PLACED',
        payment_status: 'PENDING',
        items,
        subtotal,
        surge_multiplier: surgeMultiplier,
        total,
        refund_amount: 0,
        cancellation_fee: 0,
        cancelled_items: [],
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
        dropoff_lat: dropoff.lat,
        dropoff_lng: dropoff.lng,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        batch_id: null,
        eta_seconds: null,
        delay_reason: null,
        cancellation_reason: null,
        status_history: [],
        placed_at: new Date().toISOString(),
        paid_at: null,
        accepted_at: null,
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
        delivered_at: null,
        cancelled_at: null,
        updated_at: new Date().toISOString(),
      };
      const eta = estimateOrderEta(dummyForEta, null, {
        prepSeconds: restaurant.avg_prep_seconds,
      });

      const { order, created } = await store.createOrderIdempotent({
        customer_id: principal.sub,
        restaurant_id: restaurant.id,
        items,
        subtotal,
        surge_multiplier: surgeMultiplier,
        total,
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
        dropoff_lat: dropoff.lat,
        dropoff_lng: dropoff.lng,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        eta_seconds: eta.eta_seconds,
      });

      return reply
        .code(created ? 201 : 200)
        .header('X-Idempotent-Replay', created ? 'false' : 'true')
        .send({
          ...order,
          eta,
        });
    }
  );

  app.get(
    '/api/orders',
    { preHandler: createAuthGuard(jwt, { roles: ['customer'] }) },
    async (req, reply) => {
      const orders = await store.listOrders({ customer_id: req.principal!.sub, limit: 50 });
      return reply.send({ orders });
    }
  );

  app.get('/api/orders/:id', { preHandler: createAuthGuard(jwt) }, async (req, reply) => {
    const principal = req.principal!;
    const { id } = req.params as { id: string };
    const order = await store.getOrderById(id);
    if (!order) {
      throw Errors.notFound('Order not found');
    }

    const allowed = await canViewOrder(principal, order, store);
    if (!allowed) {
      throw Errors.forbidden('You do not have access to this order');
    }

    const [riderLocation, restaurant] = await Promise.all([
      order.rider_id ? geo.getRiderLocation(order.rider_id) : Promise.resolve(null),
      store.getRestaurantById(order.restaurant_id),
    ]);
    const eta = estimateOrderEta(order, riderLocation, {
      prepSeconds: restaurant?.avg_prep_seconds,
    });

    return reply.send({
      ...order,
      net_total: round2(Math.max(0, order.total - order.refund_amount)),
      eta_seconds: eta.eta_seconds,
      eta,
      rider_location: riderLocation,
    });
  });

  app.post('/api/orders/:id/status', { preHandler: createAuthGuard(jwt) }, async (req, reply) => {
    const principal = req.principal!;
    const { id } = req.params as { id: string };
    const body = parseOrThrow(updateOrderStatusSchema, req.body);

    const existing = await store.getOrderById(id);
    if (!existing) {
      throw Errors.notFound('Order not found');
    }

    // Verify ownership for non-admin roles
    if (principal.role === 'customer' && existing.customer_id !== principal.sub) {
      throw Errors.forbidden('You can only manage your own orders');
    }
    if (principal.role === 'restaurant') {
      const restId =
        principal.restaurant_id ?? (await store.getRestaurantByOwnerId(principal.sub))?.id;
      if (!restId || existing.restaurant_id !== restId) {
        throw Errors.forbidden('You can only manage orders for your own restaurant');
      }
    }
    if (principal.role === 'rider') {
      const riderId = principal.rider_id ?? (await store.getRiderByUserId(principal.sub))?.id;
      if (!riderId || existing.rider_id !== riderId) {
        throw Errors.forbidden('Only the assigned rider can update delivery status');
      }
    }

    const { order, cancelled_rider_id, policy } = await store.transitionOrderStatus({
      order_id: existing.id,
      to_status: body.status,
      actor_id: principal.sub,
      actor_role: principal.role,
      reason: body.reason ?? null,
      enqueue_dispatch_radius_km: config.DISPATCH_INITIAL_RADIUS_KM,
    });

    // Compute fresh ETA using the restaurant's configured prep time
    const [riderLocation, restaurant] = await Promise.all([
      order.rider_id ? geo.getRiderLocation(order.rider_id) : Promise.resolve(null),
      store.getRestaurantById(order.restaurant_id),
    ]);
    const eta = estimateOrderEta(order, riderLocation, {
      prepSeconds: restaurant?.avg_prep_seconds,
    });
    await store.updateOrderEtaAndDelay(order.id, eta.eta_seconds, order.delay_reason);
    order.eta_seconds = eta.eta_seconds;

    // Record audit entry for sensitive transitions
    if (order.status === 'CANCELLED' || order.status === 'READY' || order.status === 'DELIVERED') {
      await store.recordAuditLog({
        action: `order.status.${order.status.toLowerCase()}`,
        actor_id: principal.sub,
        actor_role: principal.role,
        target_type: 'order',
        target_id: order.id,
        metadata: {
          from: existing.status,
          to: order.status,
          reason: body.reason ?? null,
          ...(policy ? { cancellation_policy: policy } : {}),
          ...(order.status === 'CANCELLED'
            ? { cancellation_fee: order.cancellation_fee, refund_amount: order.refund_amount }
            : {}),
        },
        request_id: req.id,
        ip: req.ip,
      });
    }

    // Wake async dispatch worker immediately (never dispatches inside the HTTP request)
    if (order.status === 'READY' || order.status === 'DELIVERED' || cancelled_rider_id) {
      await bus.notifyDispatchWorker();
    }

    const eventType = order.status === 'CANCELLED' ? 'cancelled' : 'status';
    await bus.publishOrderEvent({
      type: eventType,
      order_id: order.id,
      timestamp: new Date().toISOString(),
      data: {
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        cancellation_fee: order.cancellation_fee,
        refund_amount: order.refund_amount,
        eta_seconds: eta.eta_seconds,
        eta_at: eta.eta_at,
        phase: eta.phase,
        reason: body.reason ?? null,
      },
    });

    return reply.send({
      ...order,
      eta,
      rider_location: riderLocation,
    });
  });

  // Full or partial item cancellation with cancellation-fee & refund calculation
  app.post(
    '/api/orders/:id/cancel',
    { preHandler: createAuthGuard(jwt, { roles: ['customer', 'restaurant', 'admin'] }) },
    async (req, reply) => {
      const principal = req.principal!;
      const { id } = req.params as { id: string };
      const body = parseOrThrow(cancelOrderSchema, req.body ?? {});

      const existing = await store.getOrderById(id);
      if (!existing) throw Errors.notFound('Order not found');

      if (principal.role === 'customer' && existing.customer_id !== principal.sub) {
        throw Errors.forbidden('You can only cancel your own orders');
      }
      if (principal.role === 'restaurant') {
        const restId =
          principal.restaurant_id ?? (await store.getRestaurantByOwnerId(principal.sub))?.id;
        if (!restId || existing.restaurant_id !== restId) {
          throw Errors.forbidden('You can only cancel orders for your own restaurant');
        }
      }

      if (body.cancel_items && body.cancel_items.length > 0) {
        const partial = await store.partialCancelOrder({
          order_id: existing.id,
          cancel_items: body.cancel_items,
          actor_id: principal.sub,
          actor_role: principal.role,
          reason: body.reason ?? null,
        });

        await store.recordAuditLog({
          action: partial.cancelled_entire_order ? 'order.cancelled' : 'order.partial_cancelled',
          actor_id: principal.sub,
          actor_role: principal.role,
          target_type: 'order',
          target_id: existing.id,
          metadata: {
            cancelled_items: partial.newly_cancelled_items,
            refund_delta: partial.refund_delta,
            reason: body.reason ?? null,
          },
          request_id: req.id,
          ip: req.ip,
        });

        if (partial.cancelled_rider_id) {
          await bus.notifyDispatchWorker();
        }

        await bus.publishOrderEvent({
          type: partial.cancelled_entire_order ? 'cancelled' : 'partial_cancel',
          order_id: existing.id,
          timestamp: new Date().toISOString(),
          data: {
            status: partial.order.status,
            payment_status: partial.order.payment_status,
            refund_delta: partial.refund_delta,
            refund_amount: partial.order.refund_amount,
            cancelled_items: partial.newly_cancelled_items,
            reason: body.reason ?? null,
          },
        });

        return reply.send({
          ...partial.order,
          refund_delta: partial.refund_delta,
          newly_cancelled_items: partial.newly_cancelled_items,
          cancelled_entire_order: partial.cancelled_entire_order,
        });
      }

      const { order, cancelled_rider_id, policy } = await store.transitionOrderStatus({
        order_id: existing.id,
        to_status: 'CANCELLED',
        actor_id: principal.sub,
        actor_role: principal.role,
        reason: body.reason ?? 'Cancelled via /cancel',
      });

      await store.recordAuditLog({
        action: 'order.cancelled',
        actor_id: principal.sub,
        actor_role: principal.role,
        target_type: 'order',
        target_id: order.id,
        metadata: {
          policy,
          cancellation_fee: order.cancellation_fee,
          refund_amount: order.refund_amount,
          reason: body.reason ?? null,
        },
        request_id: req.id,
        ip: req.ip,
      });

      if (cancelled_rider_id) await bus.notifyDispatchWorker();

      await bus.publishOrderEvent({
        type: 'cancelled',
        order_id: order.id,
        timestamp: new Date().toISOString(),
        data: {
          status: order.status,
          payment_status: order.payment_status,
          cancellation_fee: order.cancellation_fee,
          refund_amount: order.refund_amount,
          policy,
          reason: body.reason ?? null,
        },
      });

      return reply.send({
        ...order,
        cancellation_policy: policy,
      });
    }
  );

  // Admin refund endpoint
  app.post(
    '/api/orders/:id/refund',
    { preHandler: createAuthGuard(jwt, { roles: ['admin'] }) },
    async (req, reply) => {
      const principal = req.principal!;
      const { id } = req.params as { id: string };
      const body = parseOrThrow(refundOrderSchema, req.body);

      const result = await store.refundOrder({
        order_id: id,
        amount: body.amount,
        actor_id: principal.sub,
        actor_role: principal.role,
        reason: body.reason,
      });

      await store.recordAuditLog({
        action: 'order.refunded',
        actor_id: principal.sub,
        actor_role: principal.role,
        target_type: 'order',
        target_id: id,
        metadata: {
          refund_delta: result.refund_delta,
          total_refunded: result.order.refund_amount,
          payment_status: result.order.payment_status,
          reason: body.reason,
        },
        request_id: req.id,
        ip: req.ip,
      });

      await bus.publishOrderEvent({
        type: 'refund',
        order_id: id,
        timestamp: new Date().toISOString(),
        data: {
          refund_delta: result.refund_delta,
          refund_amount: result.order.refund_amount,
          payment_status: result.order.payment_status,
          reason: body.reason,
        },
      });

      return reply.send({
        ...result.order,
        refund_delta: result.refund_delta,
      });
    }
  );

  // Restaurant profile configuration (e.g. avg_prep_seconds for dynamic ETA)
  app.patch(
    '/api/restaurants/:id',
    { preHandler: createAuthGuard(jwt, { roles: ['restaurant', 'admin'] }) },
    async (req, reply) => {
      const principal = req.principal!;
      const { id } = req.params as { id: string };
      const body = parseOrThrow(updateRestaurantSchema, req.body);

      const existing = await store.getRestaurantById(id);
      if (!existing) throw Errors.notFound('Restaurant not found');

      if (principal.role === 'restaurant' && existing.owner_id !== principal.sub) {
        throw Errors.forbidden('You can only update your own restaurant');
      }

      const updated = await store.updateRestaurant(id, {
        name: body.name,
        avg_prep_seconds: body.avg_prep_seconds,
        lat: body.location?.lat,
        lng: body.location?.lng,
      });

      await store.recordAuditLog({
        action: 'restaurant.updated',
        actor_id: principal.sub,
        actor_role: principal.role,
        target_type: 'restaurant',
        target_id: id,
        metadata: body as Record<string, unknown>,
        request_id: req.id,
        ip: req.ip,
      });

      return reply.send(updated);
    }
  );
}
