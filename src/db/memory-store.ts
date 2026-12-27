import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Errors } from '../lib/errors.js';
import { round2 } from '../lib/geo.js';
import {
  applyPartialCancellation,
  calculateCancellationFee,
} from '../modules/orders/cancellation.js';
import { validateTransition } from '../modules/orders/state-machine.js';
import type {
  AuditLogRecord,
  DelayCategory,
  DispatchJobRecord,
  DispatchOfferRecord,
  OrderRecord,
  OrderStatus,
  PaymentEventRecord,
  RestaurantRecord,
  RiderRecord,
  Role,
  UserRecord,
} from '../types/domain.js';
import type { HealthCheckResult } from '../infra/interface.js';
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

function clone<T>(obj: T): T {
  return structuredClone(obj);
}

/**
 * In-memory DataStore implementing the exact same atomic transaction guarantees
 * as PostgresDataStore (serialized critical sections mimic FOR UPDATE row locks).
 */
export class MemoryDataStore implements DataStore {
  public readonly mode = 'memory' as const;
  private readonly users = new Map<string, UserRecord>();
  private readonly usersByEmail = new Map<string, string>();
  private readonly restaurants = new Map<string, RestaurantRecord>();
  private readonly riders = new Map<string, RiderRecord>();
  private readonly orders = new Map<string, OrderRecord>();
  private readonly ordersByIdempotency = new Map<string, string>();
  private readonly offers = new Map<string, DispatchOfferRecord>();
  private readonly jobsByOrder = new Map<string, DispatchJobRecord>();
  private readonly paymentEvents = new Map<string, PaymentEventRecord>();
  private readonly auditLogs: AuditLogRecord[] = [];

  private txTail: Promise<void> = Promise.resolve();

  private async withTx<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async init(): Promise<void> {}

  async ping(): Promise<HealthCheckResult> {
    return { ok: true, latency_ms: 0 };
  }

  async close(): Promise<void> {
    this.users.clear();
    this.usersByEmail.clear();
    this.restaurants.clear();
    this.riders.clear();
    this.orders.clear();
    this.ordersByIdempotency.clear();
    this.offers.clear();
    this.jobsByOrder.clear();
    this.paymentEvents.clear();
    this.auditLogs.length = 0;
  }

  async createUser(input: {
    email: string;
    password_hash: string;
    name: string;
    role: Role;
  }): Promise<UserRecord> {
    return this.withTx(() => {
      const email = input.email.toLowerCase();
      if (this.usersByEmail.has(email)) {
        throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }
      const user: UserRecord = {
        id: randomUUID(),
        email,
        password_hash: input.password_hash,
        name: input.name,
        role: input.role,
        created_at: new Date().toISOString(),
      };
      this.users.set(user.id, user);
      this.usersByEmail.set(email, user.id);
      return clone(user);
    });
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const id = this.usersByEmail.get(email.toLowerCase());
    if (!id) return null;
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  async createRestaurant(input: {
    owner_id: string;
    name: string;
    lat: number;
    lng: number;
    avg_prep_seconds?: number;
  }): Promise<RestaurantRecord> {
    return this.withTx(() => {
      const r: RestaurantRecord = {
        id: randomUUID(),
        owner_id: input.owner_id,
        name: input.name,
        lat: input.lat,
        lng: input.lng,
        avg_prep_seconds: input.avg_prep_seconds ?? 600,
        created_at: new Date().toISOString(),
      };
      this.restaurants.set(r.id, r);
      return clone(r);
    });
  }

  async getRestaurantById(id: string): Promise<RestaurantRecord | null> {
    const r = this.restaurants.get(id);
    return r ? clone(r) : null;
  }

  async getRestaurantByOwnerId(ownerId: string): Promise<RestaurantRecord | null> {
    for (const r of this.restaurants.values()) {
      if (r.owner_id === ownerId) return clone(r);
    }
    return null;
  }

  async updateRestaurant(
    id: string,
    patch: { name?: string; avg_prep_seconds?: number; lat?: number; lng?: number }
  ): Promise<RestaurantRecord | null> {
    return this.withTx(() => {
      const r = this.restaurants.get(id);
      if (!r) return null;
      if (patch.name !== undefined) r.name = patch.name;
      if (patch.avg_prep_seconds !== undefined) r.avg_prep_seconds = patch.avg_prep_seconds;
      if (patch.lat !== undefined) r.lat = patch.lat;
      if (patch.lng !== undefined) r.lng = patch.lng;
      return clone(r);
    });
  }

  async listRestaurants(): Promise<RestaurantRecord[]> {
    return Array.from(this.restaurants.values()).map(clone);
  }

  async createRider(input: {
    user_id: string;
    name: string;
    capacity: number;
  }): Promise<RiderRecord> {
    return this.withTx(() => {
      const rider: RiderRecord = {
        id: randomUUID(),
        user_id: input.user_id,
        name: input.name,
        capacity: input.capacity,
        is_online: false,
        lat: null,
        lng: null,
        heading: null,
        speed_kmh: null,
        last_seen_at: null,
        created_at: new Date().toISOString(),
      };
      this.riders.set(rider.id, rider);
      return clone(rider);
    });
  }

  async getRiderById(id: string): Promise<RiderRecord | null> {
    const r = this.riders.get(id);
    return r ? clone(r) : null;
  }

  async getRiderByUserId(userId: string): Promise<RiderRecord | null> {
    for (const r of this.riders.values()) {
      if (r.user_id === userId) return clone(r);
    }
    return null;
  }

  async listRiders(): Promise<RiderRecord[]> {
    return Array.from(this.riders.values()).map(clone);
  }

  async updateRiderLocation(input: {
    rider_id: string;
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number | null;
    seen_at: string;
  }): Promise<RiderRecord | null> {
    return this.withTx(() => {
      const rider = this.riders.get(input.rider_id);
      if (!rider) return null;
      rider.lat = input.lat;
      rider.lng = input.lng;
      rider.heading = input.heading;
      rider.speed_kmh = input.speed_kmh;
      rider.is_online = true;
      rider.last_seen_at = input.seen_at;
      return clone(rider);
    });
  }

  async markRidersOffline(
    riderIds: string[]
  ): Promise<{ rider_id: string; requeued_order_ids: string[] }[]> {
    return this.withTx(() => {
      const idSet = new Set(riderIds);
      const now = new Date().toISOString();
      const byRider = new Map<string, Set<string>>();
      for (const id of riderIds) {
        const rider = this.riders.get(id);
        if (rider) rider.is_online = false;
        byRider.set(id, new Set());
      }
      const orderIdsToRequeue = new Set<string>();
      for (const offer of this.offers.values()) {
        if (idSet.has(offer.rider_id) && offer.status === 'PENDING') {
          offer.status = 'EXPIRED';
          offer.responded_at = now;
          byRider.get(offer.rider_id)?.add(offer.order_id);
          orderIdsToRequeue.add(offer.order_id);
        }
      }
      for (const orderId of orderIdsToRequeue) {
        const job = this.jobsByOrder.get(orderId);
        if (job && (job.status === 'PENDING' || job.status === 'EXHAUSTED')) {
          job.status = 'PENDING';
          job.next_run_at = now;
          job.updated_at = now;
        }
      }
      return riderIds.map((rider_id) => ({
        rider_id,
        requeued_order_ids: Array.from(byRider.get(rider_id) ?? []),
      }));
    });
  }

  async getRiderActiveOrders(riderId: string): Promise<OrderRecord[]> {
    const list: OrderRecord[] = [];
    for (const o of this.orders.values()) {
      if (o.rider_id === riderId && (o.status === 'READY' || o.status === 'PICKED_UP')) {
        list.push(clone(o));
      }
    }
    list.sort((a, b) => (a.assigned_at ?? '').localeCompare(b.assigned_at ?? ''));
    return list;
  }

  async getRiderActiveOrderCounts(riderIds: string[]): Promise<Map<string, number>> {
    const set = new Set(riderIds);
    const counts = new Map<string, number>();
    for (const o of this.orders.values()) {
      if (o.rider_id && set.has(o.rider_id) && (o.status === 'READY' || o.status === 'PICKED_UP')) {
        counts.set(o.rider_id, (counts.get(o.rider_id) ?? 0) + 1);
      }
    }
    return counts;
  }

  async getRiderIdsWithPendingOffers(riderIds: string[]): Promise<Set<string>> {
    const idSet = new Set(riderIds);
    const out = new Set<string>();
    const nowMs = Date.now();
    for (const offer of this.offers.values()) {
      if (
        idSet.has(offer.rider_id) &&
        offer.status === 'PENDING' &&
        Date.parse(offer.expires_at) > nowMs
      ) {
        out.add(offer.rider_id);
      }
    }
    return out;
  }

  async createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult> {
    return this.withTx(() => {
      if (input.idempotency_key) {
        const key = `${input.customer_id}::${input.idempotency_key}`;
        const existingId = this.ordersByIdempotency.get(key);
        if (existingId) {
          const existing = this.orders.get(existingId)!;
          if (
            existing.request_hash &&
            input.request_hash &&
            existing.request_hash !== input.request_hash
          ) {
            throw Errors.conflict(
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key was already used with a different request payload'
            );
          }
          return { order: clone(existing), created: false };
        }
      }

      const now = new Date().toISOString();
      const order: OrderRecord = {
        id: randomUUID(),
        customer_id: input.customer_id,
        restaurant_id: input.restaurant_id,
        rider_id: null,
        status: 'PLACED',
        payment_status: 'PENDING',
        items: clone(input.items),
        subtotal: input.subtotal,
        surge_multiplier: input.surge_multiplier,
        total: input.total,
        refund_amount: 0,
        cancellation_fee: 0,
        cancelled_items: [],
        pickup_lat: input.pickup_lat,
        pickup_lng: input.pickup_lng,
        dropoff_lat: input.dropoff_lat,
        dropoff_lng: input.dropoff_lng,
        idempotency_key: input.idempotency_key,
        request_hash: input.request_hash,
        batch_id: null,
        eta_seconds: input.eta_seconds,
        delay_reason: null,
        cancellation_reason: null,
        status_history: [
          { status: 'PLACED', at: now, actor_id: input.customer_id, actor_role: 'customer' },
        ],
        placed_at: now,
        paid_at: null,
        accepted_at: null,
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
        delivered_at: null,
        cancelled_at: null,
        updated_at: now,
      };
      this.orders.set(order.id, order);
      if (input.idempotency_key) {
        this.ordersByIdempotency.set(`${input.customer_id}::${input.idempotency_key}`, order.id);
      }
      return { order: clone(order), created: true };
    });
  }

  async getOrderById(id: string): Promise<OrderRecord | null> {
    const o = this.orders.get(id);
    return o ? clone(o) : null;
  }

  async getLatestOrderForCustomer(customerId: string): Promise<OrderRecord | null> {
    let latest: OrderRecord | null = null;
    for (const o of this.orders.values()) {
      if (o.customer_id !== customerId) continue;
      if (!latest || o.placed_at > latest.placed_at) latest = o;
    }
    return latest ? clone(latest) : null;
  }

  async listOrders(filter?: {
    customer_id?: string;
    statuses?: OrderStatus[];
    limit?: number;
  }): Promise<OrderRecord[]> {
    const allowed = filter?.statuses ? new Set(filter.statuses) : null;
    const out: OrderRecord[] = [];
    for (const o of this.orders.values()) {
      if (filter?.customer_id && o.customer_id !== filter.customer_id) continue;
      if (allowed && !allowed.has(o.status)) continue;
      out.push(clone(o));
    }
    out.sort((a, b) => b.placed_at.localeCompare(a.placed_at));
    return out.slice(0, filter?.limit ?? 200);
  }

  async transitionOrderStatus(
    input: TransitionOrderInput
  ): Promise<{ order: OrderRecord; cancelled_rider_id: string | null; policy?: string }> {
    return this.withTx(() => {
      const order = this.orders.get(input.order_id);
      if (!order) throw Errors.notFound('Order not found');

      validateTransition({
        from: order.status,
        to: input.to_status,
        paymentStatus: order.payment_status,
        actorRole: input.actor_role,
      });

      const now = new Date().toISOString();
      let cancelledRiderId: string | null = null;
      let cancelPolicy: string | undefined;
      if (input.to_status === 'CANCELLED') {
        const feeCalc = calculateCancellationFee(order, input.actor_role);
        cancelPolicy = feeCalc.policy;
        order.cancellation_fee = feeCalc.cancellation_fee;
        order.refund_amount = round2(
          Math.min(order.total, order.refund_amount + feeCalc.refund_amount)
        );
        if (order.payment_status === 'PAID' && order.refund_amount >= order.total - 0.01) {
          order.payment_status = 'REFUNDED';
        }
      }
      order.status = input.to_status;
      order.updated_at = now;
      order.status_history.push({
        status: input.to_status,
        at: now,
        actor_id: input.actor_id,
        actor_role: input.actor_role,
        ...(input.reason ? { reason: input.reason } : {}),
      });

      if (input.to_status === 'ACCEPTED') {
        order.accepted_at = now;
      } else if (input.to_status === 'READY') {
        order.ready_at = now;
        if (!this.jobsByOrder.has(order.id)) {
          this.jobsByOrder.set(order.id, {
            id: randomUUID(),
            order_id: order.id,
            status: 'PENDING',
            attempt: 0,
            radius_km: input.enqueue_dispatch_radius_km ?? 3,
            excluded_rider_ids: [],
            next_run_at: now,
            locked_by: null,
            locked_at: null,
            last_error: null,
            created_at: now,
            updated_at: now,
          });
        }
      } else if (input.to_status === 'PICKED_UP') {
        order.picked_up_at = now;
      } else if (input.to_status === 'DELIVERED') {
        order.delivered_at = now;
        order.eta_seconds = 0;
      } else if (input.to_status === 'CANCELLED') {
        cancelledRiderId = order.rider_id;
        order.rider_id = null;
        order.cancelled_at = now;
        order.eta_seconds = 0;
        order.cancellation_reason = input.reason ?? 'Cancelled';
        for (const offer of this.offers.values()) {
          if (offer.order_id === order.id && offer.status === 'PENDING') {
            offer.status = 'CANCELLED';
            offer.responded_at = now;
          }
        }
        const job = this.jobsByOrder.get(order.id);
        if (job) {
          job.status = 'COMPLETED';
          job.updated_at = now;
        }
      }

      if (
        input.eta_seconds !== undefined &&
        input.to_status !== 'DELIVERED' &&
        input.to_status !== 'CANCELLED'
      ) {
        order.eta_seconds = input.eta_seconds;
      }
      if (input.delay_reason !== undefined) {
        order.delay_reason = input.delay_reason;
      }

      return { order: clone(order), cancelled_rider_id: cancelledRiderId, policy: cancelPolicy };
    });
  }

  async partialCancelOrder(input: {
    order_id: string;
    cancel_items: Array<{ name: string; quantity: number }>;
    actor_id: string;
    actor_role: Role | 'system';
    reason?: string | null;
  }): Promise<PartialCancelResult> {
    return this.withTx(() => {
      const order = this.orders.get(input.order_id);
      if (!order) throw Errors.notFound('Order not found');
      const now = new Date().toISOString();

      const partial = applyPartialCancellation({
        order,
        cancelItems: input.cancel_items,
        reason: input.reason,
        nowIso: now,
      });

      order.items = partial.remaining_items;
      order.subtotal = round2(order.items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0));
      order.cancelled_items = [...order.cancelled_items, ...partial.newly_cancelled_items];
      order.refund_amount = round2(
        Math.min(order.total, order.refund_amount + partial.refund_delta)
      );
      order.updated_at = now;

      let cancelledRiderId: string | null = null;
      if (partial.cancel_entire_order) {
        cancelledRiderId = order.rider_id;
        order.status = 'CANCELLED';
        order.rider_id = null;
        order.cancelled_at = now;
        order.eta_seconds = 0;
        order.cancellation_reason = input.reason ?? 'All items cancelled';
        order.status_history.push({
          status: 'CANCELLED',
          at: now,
          actor_id: input.actor_id,
          actor_role: input.actor_role,
          reason: order.cancellation_reason,
        });
        for (const offer of this.offers.values()) {
          if (offer.order_id === order.id && offer.status === 'PENDING') {
            offer.status = 'CANCELLED';
            offer.responded_at = now;
          }
        }
        const job = this.jobsByOrder.get(order.id);
        if (job) {
          job.status = 'COMPLETED';
          job.updated_at = now;
        }
      }

      if (order.payment_status === 'PAID' && order.refund_amount >= order.total - 0.01) {
        order.payment_status = 'REFUNDED';
      }

      return {
        order: clone(order),
        newly_cancelled_items: partial.newly_cancelled_items,
        refund_delta: partial.refund_delta,
        cancelled_entire_order: partial.cancel_entire_order,
        cancelled_rider_id: cancelledRiderId,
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
    return this.withTx(() => {
      const order = this.orders.get(input.order_id);
      if (!order) throw Errors.notFound('Order not found');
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
      order.refund_amount = round2(order.refund_amount + refundDelta);
      if (order.refund_amount >= order.total - 0.01) {
        order.payment_status = 'REFUNDED';
      }
      order.updated_at = new Date().toISOString();
      return { order: clone(order), refund_delta: refundDelta };
    });
  }

  async updateOrderEtaAndDelay(
    orderId: string,
    etaSeconds: number | null,
    delayReason: DelayCategory | null
  ): Promise<void> {
    return this.withTx(() => {
      const order = this.orders.get(orderId);
      if (!order) return;
      order.eta_seconds = etaSeconds;
      order.delay_reason = delayReason;
      order.updated_at = new Date().toISOString();
    });
  }

  async processPaymentWebhook(input: ProcessPaymentInput): Promise<ProcessPaymentResult> {
    return this.withTx(() => {
      const payloadHash = sha256(input.raw_payload);
      const existingEvent = this.paymentEvents.get(input.event_id);
      const order = this.orders.get(input.order_id);
      if (!order) throw Errors.notFound('Order not found for payment webhook');

      if (existingEvent) {
        const sameOrder = existingEvent.order_id === input.order_id;
        const sameType = existingEvent.event_type === input.event_type;
        const sameAmount = Math.abs(existingEvent.amount - input.amount) <= 0.01;
        const sameRaw = existingEvent.raw_payload === input.raw_payload;
        const sameHash = hashesEqual(existingEvent.payload_hash, payloadHash);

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
          order: clone(order),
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

      const now = new Date().toISOString();
      this.paymentEvents.set(input.event_id, {
        event_id: input.event_id,
        event_type: input.event_type,
        order_id: input.order_id,
        amount: input.amount,
        raw_payload: input.raw_payload,
        payload_hash: payloadHash,
        processed_at: now,
      });

      if (!input.succeeded) {
        order.payment_status = 'FAILED';
        order.updated_at = now;
        return {
          duplicate: false,
          order: clone(order),
          transitioned_to_accepted: false,
          payment_status: 'FAILED',
        };
      }

      order.payment_status = 'PAID';
      if (!order.paid_at) order.paid_at = now;
      let transitioned = false;
      if (order.status === 'PLACED') {
        order.status = 'ACCEPTED';
        order.accepted_at = now;
        order.status_history.push({
          status: 'ACCEPTED',
          at: now,
          actor_id: 'payment-webhook',
          actor_role: 'system',
          reason: `Payment succeeded (${input.event_id})`,
        });
        transitioned = true;
      }
      order.updated_at = now;

      return {
        duplicate: false,
        order: clone(order),
        transitioned_to_accepted: transitioned,
        payment_status: 'PAID',
      };
    });
  }

  async getPaymentEvent(eventId: string): Promise<PaymentEventRecord | null> {
    const e = this.paymentEvents.get(eventId);
    return e ? clone(e) : null;
  }

  async getPendingOffersForRider(riderId: string, nowIso: string): Promise<DispatchOfferRecord[]> {
    const nowMs = Date.parse(nowIso);
    const out: DispatchOfferRecord[] = [];
    for (const offer of this.offers.values()) {
      if (
        offer.rider_id === riderId &&
        offer.status === 'PENDING' &&
        Date.parse(offer.expires_at) > nowMs
      ) {
        out.push(clone(offer));
      }
    }
    out.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return out;
  }

  async getOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]> {
    const out: DispatchOfferRecord[] = [];
    for (const offer of this.offers.values()) {
      if (offer.order_id === orderId) out.push(clone(offer));
    }
    out.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return out;
  }

  async expireStaleOffersForOrder(orderId: string, nowIso: string): Promise<string[]> {
    return this.withTx(() => {
      const nowMs = Date.parse(nowIso);
      const expiredRiders: string[] = [];
      for (const offer of this.offers.values()) {
        if (
          offer.order_id === orderId &&
          offer.status === 'PENDING' &&
          Date.parse(offer.expires_at) <= nowMs
        ) {
          offer.status = 'EXPIRED';
          offer.responded_at = nowIso;
          expiredRiders.push(offer.rider_id);
        }
      }
      return expiredRiders;
    });
  }

  async createOfferAtomic(input: CreateOfferInput): Promise<CreateOfferResult> {
    return this.withTx(() => {
      const order = this.orders.get(input.order_id);
      if (!order) return { offer: null, reason: 'ORDER_NOT_FOUND' };
      if (order.status !== 'READY' || order.rider_id !== null) {
        return { offer: null, reason: 'ORDER_NOT_DISPATCHABLE' };
      }

      const nowMs = Date.now();
      for (const existing of this.offers.values()) {
        if (
          existing.order_id === input.order_id &&
          existing.status === 'PENDING' &&
          Date.parse(existing.expires_at) > nowMs
        ) {
          return { offer: null, reason: 'ORDER_ALREADY_OFFERED' };
        }
        if (
          existing.order_id === input.order_id &&
          existing.rider_id === input.rider_id &&
          existing.status === 'PENDING'
        ) {
          return { offer: null, reason: 'DUPLICATE_OFFER' };
        }
      }

      const rider = this.riders.get(input.rider_id);
      if (!rider) return { offer: null, reason: 'RIDER_NOT_FOUND' };
      if (!rider.is_online) return { offer: null, reason: 'RIDER_OFFLINE' };

      let activeCount = 0;
      for (const o of this.orders.values()) {
        if (o.rider_id === rider.id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
          activeCount++;
        }
      }
      if (activeCount >= rider.capacity) {
        return { offer: null, reason: 'RIDER_AT_CAPACITY' };
      }

      const offer: DispatchOfferRecord = {
        id: randomUUID(),
        order_id: input.order_id,
        rider_id: input.rider_id,
        status: 'PENDING',
        distance_km: input.distance_km,
        score: input.score,
        is_batched: input.is_batched,
        batch_order_id: input.batch_order_id,
        surge_multiplier: input.surge_multiplier,
        expires_at: input.expires_at,
        responded_at: null,
        created_at: new Date().toISOString(),
      };
      this.offers.set(offer.id, offer);
      return { offer: clone(offer) };
    });
  }

  async acceptOfferAtomic(input: {
    rider_id: string;
    offer_id: string;
    offline_cutoff_iso: string;
  }): Promise<AcceptOfferResult> {
    return this.withTx(() => {
      const offer = this.offers.get(input.offer_id);
      if (!offer) throw Errors.notFound('Offer not found');
      if (offer.rider_id !== input.rider_id) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.status}`, {
          offer_status: offer.status,
        });
      }
      if (Date.parse(offer.expires_at) <= Date.now()) {
        offer.status = 'EXPIRED';
        offer.responded_at = new Date().toISOString();
        throw Errors.conflict('OFFER_EXPIRED', 'Offer has expired');
      }

      const order = this.orders.get(offer.order_id);
      if (!order) throw Errors.notFound('Order not found');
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

      const rider = this.riders.get(input.rider_id);
      if (!rider) throw Errors.notFound('Rider not found');
      if (
        !rider.is_online ||
        !rider.last_seen_at ||
        rider.last_seen_at < input.offline_cutoff_iso
      ) {
        throw Errors.conflict('RIDER_OFFLINE', 'Rider must be online to accept an offer');
      }

      const activeOrders: OrderRecord[] = [];
      for (const o of this.orders.values()) {
        if (o.rider_id === rider.id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
          activeOrders.push(o);
        }
      }
      if (activeOrders.length >= rider.capacity) {
        throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider has reached maximum carrying capacity', {
          capacity: rider.capacity,
          active_orders: activeOrders.length,
        });
      }

      // Check invariant: no other accepted offer for this order
      for (const other of this.offers.values()) {
        if (other.order_id === order.id && other.status === 'ACCEPTED') {
          throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order already has an accepted offer');
        }
      }

      let batchId: string | null = null;
      if (activeOrders.length > 0) {
        batchId = activeOrders[0].batch_id ?? activeOrders[0].id;
        if (!activeOrders[0].batch_id) activeOrders[0].batch_id = batchId;
      }

      const now = new Date().toISOString();
      offer.status = 'ACCEPTED';
      offer.responded_at = now;

      const expiredOtherOfferIds: string[] = [];
      for (const other of this.offers.values()) {
        if (other.order_id === order.id && other.id !== offer.id && other.status === 'PENDING') {
          other.status = 'EXPIRED';
          other.responded_at = now;
          expiredOtherOfferIds.push(other.id);
        }
      }

      order.rider_id = rider.id;
      order.assigned_at = now;
      order.batch_id = batchId;
      order.updated_at = now;

      const job = this.jobsByOrder.get(order.id);
      if (job) {
        job.status = 'COMPLETED';
        job.updated_at = now;
      }

      return {
        offer: clone(offer),
        order: clone(order),
        rider: clone(rider),
        expired_other_offer_ids: expiredOtherOfferIds,
      };
    });
  }

  async rejectOfferAtomic(input: {
    rider_id: string;
    offer_id: string;
  }): Promise<RejectOfferResult> {
    return this.withTx(() => {
      const offer = this.offers.get(input.offer_id);
      if (!offer) throw Errors.notFound('Offer not found');
      if (offer.rider_id !== input.rider_id) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
      }
      const now = new Date().toISOString();
      offer.status = 'REJECTED';
      offer.responded_at = now;

      const order = this.orders.get(offer.order_id)!;
      const job = this.jobsByOrder.get(offer.order_id);
      if (job) {
        job.status = 'PENDING';
        job.next_run_at = now;
        if (!job.excluded_rider_ids.includes(input.rider_id)) {
          job.excluded_rider_ids.push(input.rider_id);
        }
        job.updated_at = now;
      }
      return { offer: clone(offer), order: clone(order) };
    });
  }

  async claimDueDispatchJobs(
    workerId: string,
    limit: number,
    nowIso: string
  ): Promise<DispatchJobRecord[]> {
    return this.withTx(() => {
      const nowMs = Date.parse(nowIso);
      const staleLockMs = nowMs - 30_000;
      const due: DispatchJobRecord[] = [];
      for (const job of this.jobsByOrder.values()) {
        const isDuePending = job.status === 'PENDING' && Date.parse(job.next_run_at) <= nowMs;
        const isStaleProc =
          job.status === 'PROCESSING' &&
          job.locked_at !== null &&
          Date.parse(job.locked_at) < staleLockMs;
        if (isDuePending || isStaleProc) due.push(job);
      }
      due.sort((a, b) => a.next_run_at.localeCompare(b.next_run_at));
      const claimed = due.slice(0, limit);
      for (const job of claimed) {
        job.status = 'PROCESSING';
        job.locked_by = workerId;
        job.locked_at = nowIso;
        job.updated_at = nowIso;
      }
      return claimed.map(clone);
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
    return this.withTx(() => {
      for (const job of this.jobsByOrder.values()) {
        if (job.id === input.job_id) {
          job.status = 'PENDING';
          job.next_run_at = input.next_run_at;
          job.attempt = input.attempt;
          job.radius_km = input.radius_km;
          job.excluded_rider_ids = [...input.excluded_rider_ids];
          job.last_error = input.last_error ?? null;
          job.locked_by = null;
          job.locked_at = null;
          job.updated_at = new Date().toISOString();
          return;
        }
      }
    });
  }

  async completeDispatchJob(
    jobId: string,
    status: 'COMPLETED' | 'EXHAUSTED' = 'COMPLETED',
    lastError?: string | null
  ): Promise<void> {
    return this.withTx(() => {
      for (const job of this.jobsByOrder.values()) {
        if (job.id === jobId) {
          job.status = status;
          job.last_error = lastError ?? null;
          job.locked_by = null;
          job.locked_at = null;
          job.updated_at = new Date().toISOString();
          return;
        }
      }
    });
  }

  async ensureDispatchJobForOrder(orderId: string, radiusKm: number): Promise<void> {
    return this.withTx(() => {
      const now = new Date().toISOString();
      const existing = this.jobsByOrder.get(orderId);
      if (existing) {
        if (existing.status === 'PENDING' || existing.status === 'EXHAUSTED') {
          existing.status = 'PENDING';
          existing.next_run_at = now;
          existing.updated_at = now;
        }
        return;
      }
      this.jobsByOrder.set(orderId, {
        id: randomUUID(),
        order_id: orderId,
        status: 'PENDING',
        attempt: 0,
        radius_km: radiusKm,
        excluded_rider_ids: [],
        next_run_at: now,
        locked_by: null,
        locked_at: null,
        last_error: null,
        created_at: now,
        updated_at: now,
      });
    });
  }

  async recordAuditLog(input: RecordAuditLogInput): Promise<AuditLogRecord> {
    return this.withTx(() => {
      const record: AuditLogRecord = {
        id: randomUUID(),
        action: input.action,
        actor_id: input.actor_id ?? null,
        actor_role: input.actor_role ?? null,
        target_type: input.target_type,
        target_id: input.target_id,
        metadata: clone(input.metadata ?? {}),
        request_id: input.request_id ?? null,
        ip: input.ip ?? null,
        created_at: new Date().toISOString(),
      };
      this.auditLogs.push(record);
      return clone(record);
    });
  }

  async listAuditLogs(filter?: {
    action?: string;
    target_id?: string;
    limit?: number;
  }): Promise<AuditLogRecord[]> {
    let items = this.auditLogs.slice();
    if (filter?.action) items = items.filter((a) => a.action === filter.action);
    if (filter?.target_id) items = items.filter((a) => a.target_id === filter.target_id);
    items.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const limit = Math.min(500, Math.max(1, filter?.limit ?? 100));
    return items.slice(0, limit).map(clone);
  }

  async getOpsMetrics(): Promise<OpsMetricsSnapshot> {
    const orders_by_status: Record<string, number> = {};
    let batched = 0;
    const riderActiveCounts = new Map<string, number>();
    for (const o of this.orders.values()) {
      orders_by_status[o.status] = (orders_by_status[o.status] ?? 0) + 1;
      if (o.batch_id) batched++;
      if (o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
        riderActiveCounts.set(o.rider_id, (riderActiveCounts.get(o.rider_id) ?? 0) + 1);
      }
    }

    let onlineRiders = 0;
    let capacityViolations = 0;
    for (const r of this.riders.values()) {
      if (r.is_online) onlineRiders++;
      if ((riderActiveCounts.get(r.id) ?? 0) > r.capacity) capacityViolations++;
    }

    const acceptedByOrder = new Map<string, number>();
    let pendingOffers = 0;
    const nowMs = Date.now();
    for (const offer of this.offers.values()) {
      if (offer.status === 'PENDING' && Date.parse(offer.expires_at) > nowMs) pendingOffers++;
      if (offer.status === 'ACCEPTED') {
        acceptedByOrder.set(offer.order_id, (acceptedByOrder.get(offer.order_id) ?? 0) + 1);
      }
    }
    let doubleAssigned = 0;
    for (const cnt of acceptedByOrder.values()) {
      if (cnt > 1) doubleAssigned++;
    }

    let pendingJobs = 0;
    let oldestAgeSec = 0;
    for (const j of this.jobsByOrder.values()) {
      if (j.status === 'PENDING') {
        pendingJobs++;
        const ageSec = Math.max(0, Math.floor((nowMs - Date.parse(j.created_at)) / 1000));
        if (ageSec > oldestAgeSec) oldestAgeSec = ageSec;
      }
    }

    return {
      orders_by_status,
      online_riders: onlineRiders,
      total_riders: this.riders.size,
      pending_offers: pendingOffers,
      pending_dispatch_jobs: pendingJobs,
      oldest_pending_job_age_seconds: oldestAgeSec,
      double_assigned_orders: doubleAssigned,
      capacity_violations: capacityViolations,
      batched_orders: batched,
    };
  }
}
