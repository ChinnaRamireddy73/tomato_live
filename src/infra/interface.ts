import type { Role, RiderLocationSnapshot, TrackingEvent } from '../types/domain.js';

export interface TrackingTicketPayload {
  order_id: string;
  user_id: string;
  role: Role;
  restaurant_id?: string;
  rider_id?: string;
  created_at: string;
}

export interface TicketStore {
  issue(
    payload: TrackingTicketPayload,
    ttlSeconds: number
  ): Promise<{ ticket: string; expires_at: string }>;
  consume(ticket: string): Promise<TrackingTicketPayload | null>;
  close(): Promise<void>;
}

export interface NearbyRider {
  rider_id: string;
  distance_km: number;
  lat: number;
  lng: number;
}

export interface HealthCheckResult {
  ok: boolean;
  latency_ms: number;
  error?: string;
}

export interface GeoStore {
  ping(): Promise<HealthCheckResult>;
  upsertRiderLocation(snapshot: RiderLocationSnapshot, offlineSeconds: number): Promise<void>;
  getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null>;
  findNearbyRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    offlineSeconds: number
  ): Promise<NearbyRider[]>;
  getStaleRiderIds(cutoffEpochMs: number): Promise<string[]>;
  removeRiders(riderIds: string[]): Promise<void>;
  countOnlineRiders(offlineSeconds: number): Promise<number>;
  getAllOnlineLocations(offlineSeconds: number): Promise<RiderLocationSnapshot[]>;
  close(): Promise<void>;
}

export type TrackingEventListener = (event: TrackingEvent) => void;
export type DispatchWakeListener = () => void;

export interface EventBus {
  publishOrderEvent(event: TrackingEvent): Promise<void>;
  subscribeOrder(orderId: string, listener: TrackingEventListener): Promise<() => Promise<void>>;
  notifyDispatchWorker(): Promise<void>;
  onDispatchWake(listener: DispatchWakeListener): Promise<() => Promise<void>>;
  getActiveSubscriberCount(): number;
  close(): Promise<void>;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  reset_at_epoch_seconds: number;
}

export interface RateLimiter {
  consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
  close(): Promise<void>;
}
