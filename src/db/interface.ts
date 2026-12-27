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
  PaymentStatus,
  RestaurantRecord,
  RiderRecord,
  Role,
  UserRecord,
} from '../types/domain.js';
import type { HealthCheckResult } from '../infra/interface.js';

export interface CreateOrderInput {
  customer_id: string;
  restaurant_id: string;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  request_hash: string | null;
  eta_seconds: number | null;
}

export interface CreateOrderResult {
  order: OrderRecord;
  created: boolean;
}

export interface TransitionOrderInput {
  order_id: string;
  to_status: OrderStatus;
  actor_id: string;
  actor_role: Role | 'system';
  reason?: string | null;
  enqueue_dispatch_radius_km?: number;
  delay_reason?: DelayCategory | null;
  eta_seconds?: number | null;
}

export interface ProcessPaymentInput {
  event_id: string;
  event_type: string;
  order_id: string;
  amount: number;
  raw_payload: string;
  succeeded: boolean;
}

export interface ProcessPaymentResult {
  duplicate: boolean;
  order: OrderRecord;
  transitioned_to_accepted: boolean;
  payment_status: PaymentStatus;
}

export interface AcceptOfferResult {
  offer: DispatchOfferRecord;
  order: OrderRecord;
  rider: RiderRecord;
  expired_other_offer_ids: string[];
}

export interface RejectOfferResult {
  offer: DispatchOfferRecord;
  order: OrderRecord;
}

export interface CreateOfferInput {
  order_id: string;
  rider_id: string;
  distance_km: number;
  score: number;
  is_batched: boolean;
  batch_order_id: string | null;
  surge_multiplier: number;
  expires_at: string;
}

export interface CreateOfferResult {
  offer: DispatchOfferRecord | null;
  reason?: string;
}

export interface RecordAuditLogInput {
  action: string;
  actor_id?: string | null;
  actor_role?: Role | 'system' | null;
  target_type: string;
  target_id: string;
  metadata?: Record<string, unknown>;
  request_id?: string | null;
  ip?: string | null;
}

export interface PartialCancelResult {
  order: OrderRecord;
  newly_cancelled_items: CancelledItemRecord[];
  refund_delta: number;
  cancelled_entire_order: boolean;
  cancelled_rider_id: string | null;
}

export interface RefundOrderResult {
  order: OrderRecord;
  refund_delta: number;
}

export interface OpsMetricsSnapshot {
  orders_by_status: Record<string, number>;
  online_riders: number;
  total_riders: number;
  pending_offers: number;
  pending_dispatch_jobs: number;
  oldest_pending_job_age_seconds: number;
  double_assigned_orders: number;
  capacity_violations: number;
  batched_orders: number;
}

export interface DataStore {
  readonly mode: 'postgres' | 'memory';
  init(): Promise<void>;
  ping(): Promise<HealthCheckResult>;
  close(): Promise<void>;

  // Users / Auth
  createUser(input: {
    email: string;
    password_hash: string;
    name: string;
    role: Role;
  }): Promise<UserRecord>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserById(id: string): Promise<UserRecord | null>;

  // Restaurants
  createRestaurant(input: {
    owner_id: string;
    name: string;
    lat: number;
    lng: number;
    avg_prep_seconds?: number;
  }): Promise<RestaurantRecord>;
  getRestaurantById(id: string): Promise<RestaurantRecord | null>;
  getRestaurantByOwnerId(ownerId: string): Promise<RestaurantRecord | null>;
  updateRestaurant(
    id: string,
    patch: { name?: string; avg_prep_seconds?: number; lat?: number; lng?: number }
  ): Promise<RestaurantRecord | null>;
  listRestaurants(): Promise<RestaurantRecord[]>;

  // Riders
  createRider(input: { user_id: string; name: string; capacity: number }): Promise<RiderRecord>;
  getRiderById(id: string): Promise<RiderRecord | null>;
  getRiderByUserId(userId: string): Promise<RiderRecord | null>;
  listRiders(): Promise<RiderRecord[]>;
  updateRiderLocation(input: {
    rider_id: string;
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number | null;
    seen_at: string;
  }): Promise<RiderRecord | null>;
  markRidersOffline(
    riderIds: string[]
  ): Promise<{ rider_id: string; requeued_order_ids: string[] }[]>;
  getRiderActiveOrders(riderId: string): Promise<OrderRecord[]>;
  getRiderActiveOrderCounts(riderIds: string[]): Promise<Map<string, number>>;
  getRiderIdsWithPendingOffers(riderIds: string[]): Promise<Set<string>>;

  // Orders
  createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult>;
  getOrderById(id: string): Promise<OrderRecord | null>;
  getLatestOrderForCustomer(customerId: string): Promise<OrderRecord | null>;
  listOrders(filter?: {
    customer_id?: string;
    statuses?: OrderStatus[];
    limit?: number;
  }): Promise<OrderRecord[]>;
  transitionOrderStatus(
    input: TransitionOrderInput
  ): Promise<{ order: OrderRecord; cancelled_rider_id: string | null; policy?: string }>;
  partialCancelOrder(input: {
    order_id: string;
    cancel_items: Array<{ name: string; quantity: number }>;
    actor_id: string;
    actor_role: Role | 'system';
    reason?: string | null;
  }): Promise<PartialCancelResult>;
  refundOrder(input: {
    order_id: string;
    amount: number;
    actor_id: string;
    actor_role: Role | 'system';
    reason: string;
  }): Promise<RefundOrderResult>;
  updateOrderEtaAndDelay(
    orderId: string,
    etaSeconds: number | null,
    delayReason: DelayCategory | null
  ): Promise<void>;

  // Payments
  processPaymentWebhook(input: ProcessPaymentInput): Promise<ProcessPaymentResult>;
  getPaymentEvent(eventId: string): Promise<PaymentEventRecord | null>;

  // Dispatch offers
  getPendingOffersForRider(riderId: string, nowIso: string): Promise<DispatchOfferRecord[]>;
  getOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]>;
  expireStaleOffersForOrder(orderId: string, nowIso: string): Promise<string[]>;
  createOfferAtomic(input: CreateOfferInput): Promise<CreateOfferResult>;
  acceptOfferAtomic(input: {
    rider_id: string;
    offer_id: string;
    offline_cutoff_iso: string;
  }): Promise<AcceptOfferResult>;
  rejectOfferAtomic(input: { rider_id: string; offer_id: string }): Promise<RejectOfferResult>;

  // Dispatch job queue
  claimDueDispatchJobs(
    workerId: string,
    limit: number,
    nowIso: string
  ): Promise<DispatchJobRecord[]>;
  rescheduleDispatchJob(input: {
    job_id: string;
    next_run_at: string;
    attempt: number;
    radius_km: number;
    excluded_rider_ids: string[];
    last_error?: string | null;
  }): Promise<void>;
  completeDispatchJob(
    jobId: string,
    status?: 'COMPLETED' | 'EXHAUSTED',
    lastError?: string | null
  ): Promise<void>;
  ensureDispatchJobForOrder(orderId: string, radiusKm: number): Promise<void>;

  // Audit logs
  recordAuditLog(input: RecordAuditLogInput): Promise<AuditLogRecord>;
  listAuditLogs(filter?: {
    action?: string;
    target_id?: string;
    limit?: number;
  }): Promise<AuditLogRecord[]>;

  // Ops / metrics
  getOpsMetrics(): Promise<OpsMetricsSnapshot>;
}
