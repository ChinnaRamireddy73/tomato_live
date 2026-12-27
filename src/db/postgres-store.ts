import { createHash, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { Errors } from '../lib/errors.js';
import { round2 } from '../lib/geo.js';
import {
  applyPartialCancellation,
  calculateCancellationFee,
} from '../modules/orders/cancellation.js';
import { validateTransition } from '../modules/orders/state-machine.js';
import type {
  AuditLogRecord,
  CancelledItemRecord,
  DelayCategory,
  DispatchJobRecord,
  DispatchOfferRecord,
  OrderItem,
  OrderRecord,
  OrderStatus,
  PaymentEventRecord,
  RestaurantRecord,
  RiderRecord,
  Role,
  StatusHistoryEntry,
  UserRecord,
} from '../types/domain.js';
import type { HealthCheckResult } from '../infra/interface.js';
import { runMigrations } from './migrate.js';
import type {
  AcceptOfferResult,
  CreateOfferInput,
  CreateOfferResult,
  CreateOrderInput,
  CreateOrderResult,
  DataStore,
  OpsMetricsSnapshot,
  PartialCancelResult,
  ProcessPaymentInput,
  ProcessPaymentResult,
  RecordAuditLogInput,
  RefundOrderResult,
  RejectOfferResult,
  TransitionOrderInput,
} from './interface.js';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function mapOrder(row: Record<string, unknown>): OrderRecord {
  return {
    id: String(row.id),
    customer_id: String(row.customer_id),
    restaurant_id: String(row.restaurant_id),
    rider_id: row.rider_id ? String(row.rider_id) : null,
    status: row.status as OrderStatus,
    payment_status: row.payment_status as OrderRecord['payment_status'],
    items: (row.items ?? []) as OrderItem[],
    subtotal: Number(row.subtotal),
    surge_multiplier: Number(row.surge_multiplier),
    total: Number(row.total),
    refund_amount: Number(row.refund_amount ?? 0),
    cancellation_fee: Number(row.cancellation_fee ?? 0),
    cancelled_items: (row.cancelled_items ?? []) as CancelledItemRecord[],
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    idempotency_key: row.idempotency_key ? String(row.idempotency_key) : null,
    request_hash: row.request_hash ? String(row.request_hash) : null,
    batch_id: row.batch_id ? String(row.batch_id) : null,
    eta_seconds:
      row.eta_seconds === null || row.eta_seconds === undefined ? null : Number(row.eta_seconds),
    delay_reason: row.delay_reason ? (String(row.delay_reason) as DelayCategory) : null,
    cancellation_reason: row.cancellation_reason ? String(row.cancellation_reason) : null,
    status_history: (row.status_history ?? []) as StatusHistoryEntry[],
    placed_at: toIso(row.placed_at),
    paid_at: toIsoOrNull(row.paid_at),
    accepted_at: toIsoOrNull(row.accepted_at),
    ready_at: toIsoOrNull(row.ready_at),
    assigned_at: toIsoOrNull(row.assigned_at),
    picked_up_at: toIsoOrNull(row.picked_up_at),
    delivered_at: toIsoOrNull(row.delivered_at),
    cancelled_at: toIsoOrNull(row.cancelled_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapRider(row: Record<string, unknown>): RiderRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: String(row.name),
    capacity: Number(row.capacity),
    is_online: Boolean(row.is_online),
    lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
    lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
    heading: row.heading === null || row.heading === undefined ? null : Number(row.heading),
    speed_kmh: row.speed_kmh === null || row.speed_kmh === undefined ? null : Number(row.speed_kmh),
    last_seen_at: toIsoOrNull(row.last_seen_at),
    created_at: toIso(row.created_at),
  };
}

function mapOffer(row: Record<string, unknown>): DispatchOfferRecord {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    rider_id: String(row.rider_id),
    status: row.status as DispatchOfferRecord['status'],
    distance_km: Number(row.distance_km),
    score: Number(row.score),
    is_batched: Boolean(row.is_batched),
    batch_order_id: row.batch_order_id ? String(row.batch_order_id) : null,
    surge_multiplier: Number(row.surge_multiplier),
    expires_at: toIso(row.expires_at),
    responded_at: toIsoOrNull(row.responded_at),
    created_at: toIso(row.created_at),
  };
}

function mapJob(row: Record<string, unknown>): DispatchJobRecord {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    status: row.status as DispatchJobRecord['status'],
    attempt: Number(row.attempt),
    radius_km: Number(row.radius_km),
    excluded_rider_ids: (row.excluded_rider_ids ?? []) as string[],
    next_run_at: toIso(row.next_run_at),
    locked_by: row.locked_by ? String(row.locked_by) : null,
    locked_at: toIsoOrNull(row.locked_at),
    last_error: row.last_error ? String(row.last_error) : null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    email: String(row.email),
    password_hash: String(row.password_hash),
    name: String(row.name),
    role: row.role as Role,
    created_at: toIso(row.created_at),
  };
}

function mapRestaurant(row: Record<string, unknown>): RestaurantRecord {
  return {
    id: String(row.id),
    owner_id: String(row.owner_id),
    name: String(row.name),
    lat: Number(row.lat),
    lng: Number(row.lng),
    avg_prep_seconds: Number(row.avg_prep_seconds ?? 600),
    created_at: toIso(row.created_at),
  };
}

function mapAuditLog(row: Record<string, unknown>): AuditLogRecord {
  return {
    id: String(row.id),
    action: String(row.action),
    actor_id: row.actor_id ? String(row.actor_id) : null,
    actor_role: row.actor_role ? (String(row.actor_role) as Role | 'system') : null,
    target_type: String(row.target_type),
    target_id: String(row.target_id),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    request_id: row.request_id ? String(row.request_id) : null,
    ip: row.ip ? String(row.ip) : null,
    created_at: toIso(row.created_at),
  };
}

export class PostgresDataStore implements DataStore {
  public readonly mode = 'postgres' as const;
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 25,
      idleTimeoutMillis: 30_000,
    });
  }

  async init(): Promise<void> {
    await runMigrations(this.pool);
  }

  async ping(): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      await this.pool.query('SELECT 1');
      return { ok: true, latency_ms: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async createUser(input: {
    email: string;
    password_hash: string;
    name: string;
    role: Role;
  }): Promise<UserRecord> {
    try {
      const res = await this.pool.query(
        `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4) RETURNING *`,
        [input.email.toLowerCase(), input.password_hash, input.name, input.role]
      );
      return mapUser(res.rows[0]);
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === '23505') {
        throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const res = await this.pool.query(`SELECT * FROM users WHERE email = $1`, [
      email.toLowerCase(),
    ]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const res = await this.pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async createRestaurant(input: {
    owner_id: string;
    name: string;
    lat: number;
    lng: number;
    avg_prep_seconds?: number;
  }): Promise<RestaurantRecord> {
    const res = await this.pool.query(
      `INSERT INTO restaurants (owner_id, name, lat, lng, avg_prep_seconds) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.owner_id, input.name, input.lat, input.lng, input.avg_prep_seconds ?? 600]
    );
    return mapRestaurant(res.rows[0]);
  }

  async getRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const res = await this.pool.query(`SELECT * FROM restaurants WHERE id = $1`, [id]);
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async getRestaurantByOwnerId(ownerId: string): Promise<RestaurantRecord | null> {
    const res = await this.pool.query(`SELECT * FROM restaurants WHERE owner_id = $1 LIMIT 1`, [
      ownerId,
    ]);
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async updateRestaurant(
    id: string,
    patch: { name?: string; avg_prep_seconds?: number; lat?: number; lng?: number }
  ): Promise<RestaurantRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    let idx = 2;
    if (patch.name !== undefined) {
      sets.push(`name = $${idx++}`);
      params.push(patch.name);
    }
    if (patch.avg_prep_seconds !== undefined) {
      sets.push(`avg_prep_seconds = $${idx++}`);
      params.push(patch.avg_prep_seconds);
    }
    if (patch.lat !== undefined) {
      sets.push(`lat = $${idx++}`);
      params.push(patch.lat);
    }
    if (patch.lng !== undefined) {
      sets.push(`lng = $${idx}`);
      params.push(patch.lng);
    }
    if (sets.length === 0) return this.getRestaurantById(id);
    const res = await this.pool.query(
      `UPDATE restaurants SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      params
    );
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async listRestaurants(): Promise<RestaurantRecord[]> {
    const res = await this.pool.query(`SELECT * FROM restaurants ORDER BY created_at DESC`);
    return res.rows.map(mapRestaurant);
  }

  async createRider(input: {
    user_id: string;
    name: string;
    capacity: number;
  }): Promise<RiderRecord> {
    const res = await this.pool.query(
      `INSERT INTO riders (user_id, name, capacity, is_online) VALUES ($1, $2, $3, FALSE) RETURNING *`,
      [input.user_id, input.name, input.capacity]
    );
    return mapRider(res.rows[0]);
  }

  async getRiderById(id: string): Promise<RiderRecord | null> {
    const res = await this.pool.query(`SELECT * FROM riders WHERE id = $1`, [id]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async getRiderByUserId(userId: string): Promise<RiderRecord | null> {
    const res = await this.pool.query(`SELECT * FROM riders WHERE user_id = $1 LIMIT 1`, [userId]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async listRiders(): Promise<RiderRecord[]> {
    const res = await this.pool.query(`SELECT * FROM riders ORDER BY created_at DESC`);
    return res.rows.map(mapRider);
  }

  async updateRiderLocation(input: {
    rider_id: string;
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number | null;
    seen_at: string;
  }): Promise<RiderRecord | null> {
    const res = await this.pool.query(
      `UPDATE riders
       SET lat = $2, lng = $3, heading = $4, speed_kmh = $5, is_online = TRUE, last_seen_at = $6
       WHERE id = $1
       RETURNING *`,
      [input.rider_id, input.lat, input.lng, input.heading, input.speed_kmh, input.seen_at]
    );
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async markRidersOffline(
    riderIds: string[]
  ): Promise<{ rider_id: string; requeued_order_ids: string[] }[]> {
    if (riderIds.length === 0) return [];
    return this.withTx(async (client) => {
      await client.query(`UPDATE riders SET is_online = FALSE WHERE id = ANY($1::uuid[])`, [
        riderIds,
      ]);

      // Expire any pending offers for offline riders and re-wake their dispatch jobs
      const expiredRes = await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING'
         RETURNING rider_id, order_id`,
        [riderIds]
      );

      const byRider = new Map<string, Set<string>>();
      for (const id of riderIds) byRider.set(id, new Set());
      const orderIdsToRequeue = new Set<string>();
      for (const row of expiredRes.rows) {
        const rid = String(row.rider_id);
        const oid = String(row.order_id);
        byRider.get(rid)?.add(oid);
        orderIdsToRequeue.add(oid);
      }

      if (orderIdsToRequeue.size > 0) {
        await client.query(
          `UPDATE dispatch_jobs
           SET status = 'PENDING', next_run_at = NOW(), updated_at = NOW()
           WHERE order_id = ANY($1::uuid[]) AND status IN ('PENDING', 'EXHAUSTED')`,
          [Array.from(orderIdsToRequeue)]
        );
      }

      return riderIds.map((rider_id) => ({
        rider_id,
        requeued_order_ids: Array.from(byRider.get(rider_id) ?? []),
      }));
    });
  }

  async getRiderActiveOrders(riderId: string): Promise<OrderRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP') ORDER BY assigned_at ASC`,
      [riderId]
    );
    return res.rows.map(mapOrder);
  }

  async getRiderActiveOrderCounts(riderIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (riderIds.length === 0) return map;
    const res = await this.pool.query(
      `SELECT rider_id, COUNT(*)::int AS cnt
       FROM orders
       WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')
       GROUP BY rider_id`,
      [riderIds]
    );
    for (const row of res.rows) {
      map.set(String(row.rider_id), Number(row.cnt));
    }
    return map;
  }

  async getRiderIdsWithPendingOffers(riderIds: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (riderIds.length === 0) return out;
    const res = await this.pool.query(
      `SELECT DISTINCT rider_id
       FROM dispatch_offers
       WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING' AND expires_at > NOW()`,
      [riderIds]
    );
    for (const row of res.rows) out.add(String(row.rider_id));
    return out;
  }

  async createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult> {
    return this.withTx(async (client) => {
      if (input.idempotency_key) {
        const existing = await client.query(
          `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
          [input.customer_id, input.idempotency_key]
        );
        if (existing.rows[0]) {
          const order = mapOrder(existing.rows[0]);
          if (
            order.request_hash &&
            input.request_hash &&
            order.request_hash !== input.request_hash
          ) {
            throw Errors.conflict(
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key was already used with a different request payload'
            );
          }
          return { order, created: false };
        }
      }

      const now = new Date().toISOString();
      const history: StatusHistoryEntry[] = [
        { status: 'PLACED', at: now, actor_id: input.customer_id, actor_role: 'customer' },
      ];

      try {
        const inserted = await client.query(
          `INSERT INTO orders (
             customer_id, restaurant_id, status, payment_status,
             items, subtotal, surge_multiplier, total,
             pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
             idempotency_key, request_hash, eta_seconds, status_history, placed_at, updated_at
           ) VALUES (
             $1, $2, 'PLACED', 'PENDING',
             $3::jsonb, $4, $5, $6,
             $7, $8, $9, $10,
             $11, $12, $13, $14::jsonb, $15, $15
           ) RETURNING *`,
          [
            input.customer_id,
            input.restaurant_id,
            JSON.stringify(input.items),
            input.subtotal,
            input.surge_multiplier,
            input.total,
            input.pickup_lat,
            input.pickup_lng,
            input.dropoff_lat,
            input.dropoff_lng,
            input.idempotency_key,
            input.request_hash,
            input.eta_seconds,
            JSON.stringify(history),
            now,
          ]
        );
        return { order: mapOrder(inserted.rows[0]), created: true };
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === '23505' && input.idempotency_key) {
          const existing = await client.query(
            `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
            [input.customer_id, input.idempotency_key]
          );
          if (existing.rows[0]) {
            const order = mapOrder(existing.rows[0]);
            if (
              order.request_hash &&
              input.request_hash &&
              order.request_hash !== input.request_hash
            ) {
              throw Errors.conflict(
                'IDEMPOTENCY_KEY_REUSED',
                'Idempotency-Key was already used with a different request payload'
              );
            }
            return { order, created: false };
          }
        }
        throw err;
      }
    });
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    const res = await this.pool.query(`SELECT * FROM orders WHERE id = $1`, [id]);
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async getLatestOrderForCustomer(customerId: string): Promise<OrderRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM orders WHERE customer_id = $1 ORDER BY placed_at DESC LIMIT 1`,
      [customerId]
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async listOrders(filter?: {
    customer_id?: string;
    statuses?: OrderStatus[];
    limit?: number;
  }): Promise<OrderRecord[]> {
    const values: unknown[] = [];
    const conditions: string[] = [];
    if (filter?.customer_id) {
      values.push(filter.customer_id);
      conditions.push(`customer_id = $${values.length}`);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      values.push(filter.statuses);
      conditions.push(`status = ANY($${values.length}::text[])`);
    }
    values.push(filter?.limit ?? 200);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM orders ${where} ORDER BY placed_at DESC LIMIT $${values.length}`,
      values
    );
    return res.rows.map(mapOrder);
  }

  async transitionOrderStatus(
    input: TransitionOrderInput
  ): Promise<{ order: OrderRecord; cancelled_rider_id: string | null; policy?: string }> {
    return this.withTx(async (client) => {
      const res = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        input.order_id,
      ]);
      if (!res.rows[0]) {
        throw Errors.notFound('Order not found');
      }
      const order = mapOrder(res.rows[0]);

      validateTransition({
        from: order.status,
        to: input.to_status,
        paymentStatus: order.payment_status,
        actorRole: input.actor_role,
      });

      const now = new Date().toISOString();
      const history: StatusHistoryEntry[] = [
        ...order.status_history,
        {
          status: input.to_status,
          at: now,
          actor_id: input.actor_id,
          actor_role: input.actor_role,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      ];

      let cancelledRiderId: string | null = null;
      let cancelPolicy: string | undefined;
      const setClauses = ['status = $2', 'status_history = $3::jsonb', 'updated_at = $4'];
      const params: unknown[] = [order.id, input.to_status, JSON.stringify(history), now];
      let idx = 5;

      if (input.to_status === 'ACCEPTED') {
        setClauses.push(`accepted_at = $${idx++}`);
        params.push(now);
      } else if (input.to_status === 'READY') {
        setClauses.push(`ready_at = $${idx++}`);
        params.push(now);
      } else if (input.to_status === 'PICKED_UP') {
        setClauses.push(`picked_up_at = $${idx++}`);
        params.push(now);
      } else if (input.to_status === 'DELIVERED') {
        setClauses.push(`delivered_at = $${idx++}`);
        params.push(now);
        setClauses.push(`eta_seconds = 0`);
      } else if (input.to_status === 'CANCELLED') {
        cancelledRiderId = order.rider_id;
        const feeCalc = calculateCancellationFee(order, input.actor_role);
        cancelPolicy = feeCalc.policy;
        const newRefund = round2(
          Math.min(order.total, order.refund_amount + feeCalc.refund_amount)
        );
        setClauses.push(`cancelled_at = $${idx++}`);
        params.push(now);
        setClauses.push(`rider_id = NULL`);
        setClauses.push(`eta_seconds = 0`);
        setClauses.push(`cancellation_reason = $${idx++}`);
        params.push(input.reason ?? 'Cancelled');
        setClauses.push(`cancellation_fee = $${idx++}`);
        params.push(feeCalc.cancellation_fee);
        setClauses.push(`refund_amount = $${idx++}`);
        params.push(newRefund);
        if (order.payment_status === 'PAID' && newRefund >= order.total - 0.01) {
          setClauses.push(`payment_status = 'REFUNDED'`);
        }

        // Cancel open offers & complete dispatch job
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $2
           WHERE order_id = $1 AND status = 'PENDING'`,
          [order.id, now]
        );
        await client.query(
          `UPDATE dispatch_jobs SET status = 'COMPLETED', updated_at = $2 WHERE order_id = $1`,
          [order.id, now]
        );
      }

      if (
        input.eta_seconds !== undefined &&
        input.to_status !== 'DELIVERED' &&
        input.to_status !== 'CANCELLED'
      ) {
        setClauses.push(`eta_seconds = $${idx++}`);
        params.push(input.eta_seconds);
      }
      if (input.delay_reason !== undefined) {
        setClauses.push(`delay_reason = $${idx}`);
        params.push(input.delay_reason);
      }

      const updated = await client.query(
        `UPDATE orders SET ${setClauses.join(', ')} WHERE id = $1 RETURNING *`,
        params
      );

      // Enqueue async dispatch job (NEVER run dispatch inside the HTTP request!)
      if (input.to_status === 'READY') {
        const radius = input.enqueue_dispatch_radius_km ?? 3;
        await client.query(
          `INSERT INTO dispatch_jobs (order_id, status, attempt, radius_km, excluded_rider_ids, next_run_at, updated_at)
           VALUES ($1, 'PENDING', 0, $2, '[]'::jsonb, $3, $3)
           ON CONFLICT (order_id) DO NOTHING`,
          [order.id, radius, now]
        );
      }

      return {
        order: mapOrder(updated.rows[0]),
        cancelled_rider_id: cancelledRiderId,
        policy: cancelPolicy,
      };
    });
  }

  async partialCancelOrder(input: {
    order_id: string;
    cancel_items: Array<{ name: string; quantity: number }>;
    actor_id: string;
    actor_role: Role | 'system';
    reason?: string | null;
  }): Promise<PartialCancelResult> {
    return this.withTx(async (client) => {
      const res = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        input.order_id,
      ]);
      if (!res.rows[0]) throw Errors.notFound('Order not found');
      const order = mapOrder(res.rows[0]);
      const now = new Date().toISOString();

      const partial = applyPartialCancellation({
        order,
        cancelItems: input.cancel_items,
        reason: input.reason,
        nowIso: now,
      });

      const mergedCancelled = [...order.cancelled_items, ...partial.newly_cancelled_items];
      const newRefund = round2(Math.min(order.total, order.refund_amount + partial.refund_delta));
      const nextStatus: OrderStatus = partial.cancel_entire_order ? 'CANCELLED' : order.status;
      const nextPaymentStatus =
        order.payment_status === 'PAID' && newRefund >= order.total - 0.01
          ? 'REFUNDED'
          : order.payment_status;
      const nextSubtotal = round2(
        partial.remaining_items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0)
      );
      const history: StatusHistoryEntry[] = partial.cancel_entire_order
        ? [
            ...order.status_history,
            {
              status: 'CANCELLED',
              at: now,
              actor_id: input.actor_id,
              actor_role: input.actor_role,
              reason: input.reason ?? 'All items cancelled',
            },
          ]
        : order.status_history;

      const updated = await client.query(
        `UPDATE orders
         SET items = $2::jsonb,
             subtotal = $3,
             cancelled_items = $4::jsonb,
             refund_amount = $5,
             status = $6,
             payment_status = $7,
             status_history = $8::jsonb,
             cancelled_at = CASE WHEN $9 THEN $10::timestamptz ELSE cancelled_at END,
             rider_id = CASE WHEN $9 THEN NULL ELSE rider_id END,
             cancellation_reason = CASE WHEN $9 THEN $11 ELSE cancellation_reason END,
             eta_seconds = CASE WHEN $9 THEN 0 ELSE eta_seconds END,
             updated_at = $10
         WHERE id = $1
         RETURNING *`,
        [
          order.id,
          JSON.stringify(partial.remaining_items),
          nextSubtotal,
          JSON.stringify(mergedCancelled),
          newRefund,
          nextStatus,
          nextPaymentStatus,
          JSON.stringify(history),
          partial.cancel_entire_order,
          now,
          input.reason ?? 'All items cancelled',
        ]
      );

      if (partial.cancel_entire_order) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $2
           WHERE order_id = $1 AND status = 'PENDING'`,
          [order.id, now]
        );
        await client.query(
          `UPDATE dispatch_jobs SET status = 'COMPLETED', updated_at = $2 WHERE order_id = $1`,
          [order.id, now]
        );
      }

      return {
        order: mapOrder(updated.rows[0]),
        newly_cancelled_items: partial.newly_cancelled_items,
        refund_delta: partial.refund_delta,
        cancelled_entire_order: partial.cancel_entire_order,
        cancelled_rider_id: partial.cancel_entire_order ? order.rider_id : null,
      };
    });
  }

  async refundOrder(input: {
    order_id: string;
    amount: number;
    actor_id: string;
    actor_role: Role | 'system';
    reason: string;
  }): Promise<RefundOrderResult> {
    return this.withTx(async (client) => {
      const res = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        input.order_id,
      ]);
      if (!res.rows[0]) throw Errors.notFound('Order not found');
      const order = mapOrder(res.rows[0]);

      if (order.payment_status !== 'PAID' && order.payment_status !== 'REFUNDED') {
        throw Errors.conflict(
          'ORDER_NOT_PAID',
          `Cannot refund an order with payment_status=${order.payment_status}`
        );
      }

      const maxRefundable = round2(Math.max(0, order.total - order.refund_amount));
      if (input.amount > maxRefundable + 0.001) {
        throw Errors.conflict(
          'REFUND_EXCEEDS_BALANCE',
          'Refund amount exceeds remaining paid balance',
          {
            max_refundable: maxRefundable,
            requested_amount: input.amount,
          }
        );
      }

      const refundDelta = round2(Math.min(maxRefundable, input.amount));
      const newRefund = round2(order.refund_amount + refundDelta);
      const nextPaymentStatus = newRefund >= order.total - 0.01 ? 'REFUNDED' : order.payment_status;
      const now = new Date().toISOString();

      const updated = await client.query(
        `UPDATE orders
         SET refund_amount = $2, payment_status = $3, updated_at = $4
         WHERE id = $1
         RETURNING *`,
        [order.id, newRefund, nextPaymentStatus, now]
      );

      return { order: mapOrder(updated.rows[0]), refund_delta: refundDelta };
    });
  }

  async updateOrderEtaAndDelay(
    orderId: string,
    etaSeconds: number | null,
    delayReason: DelayCategory | null
  ): Promise<void> {
    await this.pool.query(
      `UPDATE orders SET eta_seconds = $2, delay_reason = $3, updated_at = NOW() WHERE id = $1`,
      [orderId, etaSeconds, delayReason]
    );
  }

  async processPaymentWebhook(input: ProcessPaymentInput): Promise<ProcessPaymentResult> {
    return this.withTx(async (client) => {
      const payloadHash = sha256(input.raw_payload);
      const existingEventRes = await client.query(
        `SELECT * FROM payment_events WHERE event_id = $1`,
        [input.event_id]
      );
      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        input.order_id,
      ]);
      if (!orderRes.rows[0]) {
        throw Errors.notFound('Order not found for payment webhook');
      }
      const order = mapOrder(orderRes.rows[0]);

      if (existingEventRes.rows[0]) {
        const ev = existingEventRes.rows[0];
        const sameOrder = String(ev.order_id) === input.order_id;
        const sameType = String(ev.event_type) === input.event_type;
        const sameAmount = Math.abs(Number(ev.amount) - input.amount) <= 0.01;
        const sameRaw = String(ev.raw_payload) === input.raw_payload;
        const sameHash = hashesEqual(String(ev.payload_hash), payloadHash);

        if (!sameOrder || !sameType || !sameAmount || !sameRaw || !sameHash) {
          throw Errors.conflict(
            'PAYMENT_EVENT_CONFLICT',
            'Payment event ID was already processed with a different payload',
            {
              event_id: input.event_id,
              order_id_match: sameOrder,
              event_type_match: sameType,
              amount_match: sameAmount,
              raw_payload_match: sameRaw && sameHash,
            }
          );
        }

        return {
          duplicate: true,
          order,
          transitioned_to_accepted: false,
          payment_status: order.payment_status,
        };
      }

      if (input.succeeded && Math.abs(input.amount - order.total) > 0.01) {
        throw Errors.badRequest('Payment amount does not match order total', {
          expected_total: order.total,
          received_amount: input.amount,
        });
      }

      await client.query(
        `INSERT INTO payment_events (event_id, event_type, order_id, amount, raw_payload, payload_hash)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          input.event_id,
          input.event_type,
          input.order_id,
          input.amount,
          input.raw_payload,
          payloadHash,
        ]
      );

      const now = new Date().toISOString();
      if (!input.succeeded) {
        const failedRes = await client.query(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = $2 WHERE id = $1 RETURNING *`,
          [order.id, now]
        );
        return {
          duplicate: false,
          order: mapOrder(failedRes.rows[0]),
          transitioned_to_accepted: false,
          payment_status: 'FAILED',
        };
      }

      // Payment succeeded: mark PAID and auto-accept if currently PLACED
      let transitioned = false;
      let nextStatus = order.status;
      const history = [...order.status_history];
      if (order.status === 'PLACED') {
        nextStatus = 'ACCEPTED';
        transitioned = true;
        history.push({
          status: 'ACCEPTED',
          at: now,
          actor_id: 'payment-webhook',
          actor_role: 'system',
          reason: `Payment succeeded (${input.event_id})`,
        });
      }

      const updated = await client.query(
        `UPDATE orders
         SET payment_status = 'PAID',
             paid_at = COALESCE(paid_at, $2),
             status = $3,
             accepted_at = CASE WHEN $4 THEN $2::timestamptz ELSE accepted_at END,
             status_history = $5::jsonb,
             updated_at = $2
         WHERE id = $1
         RETURNING *`,
        [order.id, now, nextStatus, transitioned, JSON.stringify(history)]
      );

      return {
        duplicate: false,
        order: mapOrder(updated.rows[0]),
        transitioned_to_accepted: transitioned,
        payment_status: 'PAID',
      };
    });
  }

  async getPaymentEvent(eventId: string): Promise<PaymentEventRecord | null> {
    const res = await this.pool.query(`SELECT * FROM payment_events WHERE event_id = $1`, [
      eventId,
    ]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      event_id: String(r.event_id),
      event_type: String(r.event_type),
      order_id: String(r.order_id),
      amount: Number(r.amount),
      raw_payload: String(r.raw_payload),
      payload_hash: String(r.payload_hash),
      processed_at: toIso(r.processed_at),
    };
  }

  async getPendingOffersForRider(riderId: string, nowIso: string): Promise<DispatchOfferRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > $2
       ORDER BY created_at ASC`,
      [riderId, nowIso]
    );
    return res.rows.map(mapOffer);
  }

  async getOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY created_at DESC`,
      [orderId]
    );
    return res.rows.map(mapOffer);
  }

  async expireStaleOffersForOrder(orderId: string, nowIso: string): Promise<string[]> {
    const res = await this.pool.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = $2
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= $2
       RETURNING rider_id`,
      [orderId, nowIso]
    );
    return res.rows.map((r) => String(r.rider_id));
  }

  async createOfferAtomic(input: CreateOfferInput): Promise<CreateOfferResult> {
    return this.withTx(async (client) => {
      // Lock order first, then rider (consistent lock ordering to prevent deadlocks)
      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        input.order_id,
      ]);
      if (!orderRes.rows[0]) return { offer: null, reason: 'ORDER_NOT_FOUND' };
      const order = mapOrder(orderRes.rows[0]);
      if (order.status !== 'READY' || order.rider_id !== null) {
        return { offer: null, reason: 'ORDER_NOT_DISPATCHABLE' };
      }

      // Check if an active pending offer already exists for this order
      const existingPending = await client.query(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW() LIMIT 1`,
        [input.order_id]
      );
      if (existingPending.rows[0]) {
        return { offer: null, reason: 'ORDER_ALREADY_OFFERED' };
      }

      const riderRes = await client.query(`SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [
        input.rider_id,
      ]);
      if (!riderRes.rows[0]) return { offer: null, reason: 'RIDER_NOT_FOUND' };
      const rider = mapRider(riderRes.rows[0]);
      if (!rider.is_online) return { offer: null, reason: 'RIDER_OFFLINE' };

      const activeCountRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [input.rider_id]
      );
      if (Number(activeCountRes.rows[0].cnt) >= rider.capacity) {
        return { offer: null, reason: 'RIDER_AT_CAPACITY' };
      }

      try {
        const inserted = await client.query(
          `INSERT INTO dispatch_offers (
             order_id, rider_id, status, distance_km, score, is_batched, batch_order_id, surge_multiplier, expires_at
           ) VALUES ($1, $2, 'PENDING', $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [
            input.order_id,
            input.rider_id,
            input.distance_km,
            input.score,
            input.is_batched,
            input.batch_order_id,
            input.surge_multiplier,
            input.expires_at,
          ]
        );
        return { offer: mapOffer(inserted.rows[0]) };
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === '23505') {
          return { offer: null, reason: 'DUPLICATE_OFFER' };
        }
        throw err;
      }
    });
  }

  async acceptOfferAtomic(input: {
    rider_id: string;
    offer_id: string;
    offline_cutoff_iso: string;
  }): Promise<AcceptOfferResult> {
    return this.withTx(async (client) => {
      // 1. Lock offer
      const offerRes = await client.query(
        `SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
        [input.offer_id]
      );
      if (!offerRes.rows[0]) {
        throw Errors.notFound('Offer not found');
      }
      const offer = mapOffer(offerRes.rows[0]);
      if (offer.rider_id !== input.rider_id) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.status}`, {
          offer_status: offer.status,
        });
      }
      if (Date.parse(offer.expires_at) <= Date.now()) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
          [offer.id]
        );
        throw Errors.conflict('OFFER_EXPIRED', 'Offer has expired');
      }

      // 2. Lock order (consistent ordering: order -> rider)
      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
        offer.order_id,
      ]);
      if (!orderRes.rows[0]) {
        throw Errors.notFound('Order not found');
      }
      const order = mapOrder(orderRes.rows[0]);
      if (order.status !== 'READY') {
        throw Errors.conflict('ORDER_NOT_READY', `Order is in status ${order.status}`, {
          order_status: order.status,
        });
      }
      if (order.rider_id !== null) {
        throw Errors.conflict(
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider'
        );
      }

      // 3. Lock rider and verify capacity + online status
      const riderRes = await client.query(`SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [
        input.rider_id,
      ]);
      if (!riderRes.rows[0]) {
        throw Errors.notFound('Rider not found');
      }
      const rider = mapRider(riderRes.rows[0]);
      if (
        !rider.is_online ||
        !rider.last_seen_at ||
        rider.last_seen_at < input.offline_cutoff_iso
      ) {
        throw Errors.conflict('RIDER_OFFLINE', 'Rider must be online to accept an offer');
      }

      const activeOrdersRes = await client.query(
        `SELECT id, batch_id FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [rider.id]
      );
      if (activeOrdersRes.rows.length >= rider.capacity) {
        throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider has reached maximum carrying capacity', {
          capacity: rider.capacity,
          active_orders: activeOrdersRes.rows.length,
        });
      }

      // Determine batch_id if rider already has an active order (bonus batching)
      let batchId: string | null = null;
      if (activeOrdersRes.rows.length > 0) {
        const existingBatchId = activeOrdersRes.rows[0].batch_id;
        batchId = existingBatchId ? String(existingBatchId) : String(activeOrdersRes.rows[0].id);
        if (!existingBatchId) {
          await client.query(`UPDATE orders SET batch_id = $2 WHERE id = $1`, [
            activeOrdersRes.rows[0].id,
            batchId,
          ]);
        }
      }

      const now = new Date().toISOString();
      // 4. Atomically accept offer (enforced by partial unique index uq_dispatch_offers_one_accepted_per_order!)
      const acceptedOfferRes = await client.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = $2 WHERE id = $1 RETURNING *`,
        [offer.id, now]
      );

      // 5. Expire all other pending offers for this order
      const otherExpiredRes = await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = $3
         WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'
         RETURNING id`,
        [order.id, offer.id, now]
      );

      // 6. Assign rider to order
      const updatedOrderRes = await client.query(
        `UPDATE orders
         SET rider_id = $2, assigned_at = $3, batch_id = $4, updated_at = $3
         WHERE id = $1
         RETURNING *`,
        [order.id, rider.id, now, batchId]
      );

      // 7. Complete dispatch job
      await client.query(
        `UPDATE dispatch_jobs SET status = 'COMPLETED', updated_at = $2 WHERE order_id = $1`,
        [order.id, now]
      );

      return {
        offer: mapOffer(acceptedOfferRes.rows[0]),
        order: mapOrder(updatedOrderRes.rows[0]),
        rider,
        expired_other_offer_ids: otherExpiredRes.rows.map((r) => String(r.id)),
      };
    });
  }

  async rejectOfferAtomic(input: {
    rider_id: string;
    offer_id: string;
  }): Promise<RejectOfferResult> {
    return this.withTx(async (client) => {
      const offerRes = await client.query(
        `SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
        [input.offer_id]
      );
      if (!offerRes.rows[0]) throw Errors.notFound('Offer not found');
      const offer = mapOffer(offerRes.rows[0]);
      if (offer.rider_id !== input.rider_id) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
      }
      const now = new Date().toISOString();
      const updatedOffer = await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = $2 WHERE id = $1 RETURNING *`,
        [offer.id, now]
      );
      const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1`, [offer.order_id]);

      // Add rider to excluded_rider_ids and immediately wake dispatch job
      await client.query(
        `UPDATE dispatch_jobs
         SET status = 'PENDING',
             next_run_at = $2,
             excluded_rider_ids = CASE
               WHEN excluded_rider_ids @> to_jsonb($3::text) THEN excluded_rider_ids
               ELSE excluded_rider_ids || to_jsonb($3::text)
             END,
             updated_at = $2
         WHERE order_id = $1`,
        [offer.order_id, now, input.rider_id]
      );

      return {
        offer: mapOffer(updatedOffer.rows[0]),
        order: mapOrder(orderRes.rows[0]),
      };
    });
  }

  async claimDueDispatchJobs(
    workerId: string,
    limit: number,
    nowIso: string
  ): Promise<DispatchJobRecord[]> {
    return this.withTx(async (client) => {
      const res = await client.query(
        `WITH due AS (
           SELECT id FROM dispatch_jobs
           WHERE (status = 'PENDING' AND next_run_at <= $1)
              OR (status = 'PROCESSING' AND locked_at < ($1::timestamptz - INTERVAL '30 seconds'))
           ORDER BY next_run_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE dispatch_jobs j
         SET status = 'PROCESSING', locked_by = $3, locked_at = $1, updated_at = $1
         FROM due
         WHERE j.id = due.id
         RETURNING j.*`,
        [nowIso, limit, workerId]
      );
      return res.rows.map(mapJob);
    });
  }

  async rescheduleDispatchJob(input: {
    job_id: string;
    next_run_at: string;
    attempt: number;
    radius_km: number;
    excluded_rider_ids: string[];
    last_error?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE dispatch_jobs
       SET status = 'PENDING',
           next_run_at = $2,
           attempt = $3,
           radius_km = $4,
           excluded_rider_ids = $5::jsonb,
           last_error = $6,
           locked_by = NULL,
           locked_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [
        input.job_id,
        input.next_run_at,
        input.attempt,
        input.radius_km,
        JSON.stringify(input.excluded_rider_ids),
        input.last_error ?? null,
      ]
    );
  }

  async completeDispatchJob(
    jobId: string,
    status: 'COMPLETED' | 'EXHAUSTED' = 'COMPLETED',
    lastError?: string | null
  ): Promise<void> {
    await this.pool.query(
      `UPDATE dispatch_jobs
       SET status = $2, last_error = $3, locked_by = NULL, locked_at = NULL, updated_at = NOW()
       WHERE id = $1`,
      [jobId, status, lastError ?? null]
    );
  }

  async ensureDispatchJobForOrder(orderId: string, radiusKm: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO dispatch_jobs (order_id, status, attempt, radius_km, excluded_rider_ids, next_run_at, updated_at)
       VALUES ($1, 'PENDING', 0, $2, '[]'::jsonb, NOW(), NOW())
       ON CONFLICT (order_id) DO UPDATE
       SET status = 'PENDING', next_run_at = NOW(), updated_at = NOW()
       WHERE dispatch_jobs.status IN ('PENDING', 'EXHAUSTED')`,
      [orderId, radiusKm]
    );
  }

  async recordAuditLog(input: RecordAuditLogInput): Promise<AuditLogRecord> {
    const res = await this.pool.query(
      `INSERT INTO audit_logs (action, actor_id, actor_role, target_type, target_id, metadata, request_id, ip)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       RETURNING *`,
      [
        input.action,
        input.actor_id ?? null,
        input.actor_role ?? null,
        input.target_type,
        input.target_id,
        JSON.stringify(input.metadata ?? {}),
        input.request_id ?? null,
        input.ip ?? null,
      ]
    );
    return mapAuditLog(res.rows[0]);
  }

  async listAuditLogs(filter?: {
    action?: string;
    target_id?: string;
    limit?: number;
  }): Promise<AuditLogRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (filter?.action) {
      clauses.push(`action = $${idx++}`);
      params.push(filter.action);
    }
    if (filter?.target_id) {
      clauses.push(`target_id = $${idx++}`);
      params.push(filter.target_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, filter?.limit ?? 100));
    params.push(limit);
    const res = await this.pool.query(
      `SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT $${idx}`,
      params
    );
    return res.rows.map(mapAuditLog);
  }

  async getOpsMetrics(): Promise<OpsMetricsSnapshot> {
    const [statusRes, ridersRes, offersRes, jobsRes, doubleRes, capRes, batchedRes] =
      await Promise.all([
        this.pool.query(`SELECT status, COUNT(*)::int AS cnt FROM orders GROUP BY status`),
        this.pool.query(
          `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_online)::int AS online FROM riders`
        ),
        this.pool.query(
          `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE status = 'PENDING' AND expires_at > NOW()`
        ),
        this.pool.query(
          `SELECT COUNT(*)::int AS cnt,
                COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - created_at))), 0)::int AS oldest_age
         FROM dispatch_jobs WHERE status = 'PENDING'`
        ),
        this.pool.query(
          `SELECT COUNT(*)::int AS cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
         ) t`
        ),
        this.pool.query(
          `SELECT COUNT(*)::int AS cnt FROM (
           SELECT r.id
           FROM riders r
           LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
           GROUP BY r.id, r.capacity
           HAVING COUNT(o.id) > r.capacity
         ) t`
        ),
        this.pool.query(`SELECT COUNT(*)::int AS cnt FROM orders WHERE batch_id IS NOT NULL`),
      ]);

    const orders_by_status: Record<string, number> = {};
    for (const row of statusRes.rows) {
      orders_by_status[String(row.status)] = Number(row.cnt);
    }

    return {
      orders_by_status,
      online_riders: Number(ridersRes.rows[0]?.online ?? 0),
      total_riders: Number(ridersRes.rows[0]?.total ?? 0),
      pending_offers: Number(offersRes.rows[0]?.cnt ?? 0),
      pending_dispatch_jobs: Number(jobsRes.rows[0]?.cnt ?? 0),
      oldest_pending_job_age_seconds: Number(jobsRes.rows[0]?.oldest_age ?? 0),
      double_assigned_orders: Number(doubleRes.rows[0]?.cnt ?? 0),
      capacity_violations: Number(capRes.rows[0]?.cnt ?? 0),
      batched_orders: Number(batchedRes.rows[0]?.cnt ?? 0),
    };
  }
}
