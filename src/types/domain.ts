export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type DispatchJobStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'EXHAUSTED';

export type DelayCategory =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'HIGH_DEMAND_SURGE'
  | 'RIDER_OFFLINE'
  | 'TRAFFIC_OR_ROUTE_DELAY'
  | 'ORDER_CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface CancelledItemRecord {
  name: string;
  quantity: number;
  unit_price: number;
  refund_amount: number;
  reason?: string | null;
  cancelled_at: string;
}

export interface AuditLogRecord {
  id: string;
  action: string;
  actor_id: string | null;
  actor_role: Role | 'system' | null;
  target_type: string;
  target_id: string;
  metadata: Record<string, unknown>;
  request_id: string | null;
  ip: string | null;
  created_at: string;
}

export interface StatusHistoryEntry {
  status: OrderStatus;
  at: string;
  actor_id?: string | null;
  actor_role?: Role | 'system' | null;
  reason?: string | null;
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: Role;
  created_at: string;
}

export interface RestaurantRecord {
  id: string;
  owner_id: string;
  name: string;
  lat: number;
  lng: number;
  avg_prep_seconds: number;
  created_at: string;
}

export interface RiderRecord {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  is_online: boolean;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_kmh: number | null;
  last_seen_at: string | null;
  created_at: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  total: number;
  refund_amount: number;
  cancellation_fee: number;
  cancelled_items: CancelledItemRecord[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  idempotency_key: string | null;
  request_hash: string | null;
  batch_id: string | null;
  eta_seconds: number | null;
  delay_reason: DelayCategory | null;
  cancellation_reason: string | null;
  status_history: StatusHistoryEntry[];
  placed_at: string;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  updated_at: string;
}

export interface DispatchOfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  score: number;
  is_batched: boolean;
  batch_order_id: string | null;
  surge_multiplier: number;
  expires_at: string;
  responded_at: string | null;
  created_at: string;
}

export interface DispatchJobRecord {
  id: string;
  order_id: string;
  status: DispatchJobStatus;
  attempt: number;
  radius_km: number;
  excluded_rider_ids: string[];
  next_run_at: string;
  locked_by: string | null;
  locked_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentEventRecord {
  event_id: string;
  event_type: string;
  order_id: string;
  amount: number;
  raw_payload: string;
  payload_hash: string;
  processed_at: string;
}

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  accuracy_m: number | null;
  updated_at: string;
}

export interface TrackingEvent {
  type:
    | 'snapshot'
    | 'status'
    | 'rider_assigned'
    | 'location'
    | 'eta'
    | 'partial_cancel'
    | 'refund'
    | 'cancelled';
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface EtaEstimate {
  eta_seconds: number;
  eta_at: string;
  distance_remaining_km: number;
  phase: 'PREPARING' | 'AWAITING_RIDER' | 'TO_PICKUP' | 'TO_DROPOFF' | 'COMPLETED' | 'CANCELLED';
}

export interface DelayClassification {
  category: DelayCategory;
  severity: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
  evidence: string[];
  ops_recommendation: string;
}

export interface AuthPrincipal {
  sub: string;
  role: Role;
  name: string;
  restaurant_id?: string;
  rider_id?: string;
}
