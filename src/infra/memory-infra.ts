import { createHash, randomBytes } from 'node:crypto';
import { haversineKm } from '../lib/geo.js';
import type { RiderLocationSnapshot, TrackingEvent } from '../types/domain.js';
import type {
  DispatchWakeListener,
  EventBus,
  GeoStore,
  HealthCheckResult,
  NearbyRider,
  RateLimiter,
  RateLimitResult,
  TicketStore,
  TrackingEventListener,
  TrackingTicketPayload,
} from './interface.js';

interface StoredLoc {
  snapshot: RiderLocationSnapshot;
  seenMs: number;
}

export class MemoryGeoStore implements GeoStore {
  private readonly locations = new Map<string, StoredLoc>();

  async ping(): Promise<HealthCheckResult> {
    return { ok: true, latency_ms: 0 };
  }

  async upsertRiderLocation(
    snapshot: RiderLocationSnapshot,
    _offlineSeconds: number
  ): Promise<void> {
    const seenMs = Date.parse(snapshot.updated_at) || Date.now();
    this.locations.set(snapshot.rider_id, { snapshot: { ...snapshot }, seenMs });
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
    const entry = this.locations.get(riderId);
    return entry ? { ...entry.snapshot } : null;
  }

  async findNearbyRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    offlineSeconds: number
  ): Promise<NearbyRider[]> {
    const cutoffMs = Date.now() - offlineSeconds * 1000;
    const candidates: NearbyRider[] = [];
    for (const entry of this.locations.values()) {
      if (entry.seenMs < cutoffMs) continue;
      const dist = haversineKm({ lat, lng }, { lat: entry.snapshot.lat, lng: entry.snapshot.lng });
      if (dist <= radiusKm) {
        candidates.push({
          rider_id: entry.snapshot.rider_id,
          distance_km: dist,
          lat: entry.snapshot.lat,
          lng: entry.snapshot.lng,
        });
      }
    }
    candidates.sort((a, b) => a.distance_km - b.distance_km);
    return candidates.slice(0, limit);
  }

  async getStaleRiderIds(cutoffEpochMs: number): Promise<string[]> {
    const stale: string[] = [];
    for (const [id, entry] of this.locations.entries()) {
      if (entry.seenMs < cutoffEpochMs) stale.push(id);
    }
    return stale;
  }

  async removeRiders(riderIds: string[]): Promise<void> {
    for (const id of riderIds) {
      this.locations.delete(id);
    }
  }

  async countOnlineRiders(offlineSeconds: number): Promise<number> {
    const cutoffMs = Date.now() - offlineSeconds * 1000;
    let count = 0;
    for (const entry of this.locations.values()) {
      if (entry.seenMs >= cutoffMs) count++;
    }
    return count;
  }

  async getAllOnlineLocations(offlineSeconds: number): Promise<RiderLocationSnapshot[]> {
    const cutoffMs = Date.now() - offlineSeconds * 1000;
    const out: RiderLocationSnapshot[] = [];
    for (const entry of this.locations.values()) {
      if (entry.seenMs >= cutoffMs) out.push({ ...entry.snapshot });
    }
    return out;
  }

  async close(): Promise<void> {
    this.locations.clear();
  }
}

export class MemoryEventBus implements EventBus {
  private readonly orderListeners = new Map<string, Set<TrackingEventListener>>();
  private readonly wakeListeners = new Set<DispatchWakeListener>();

  async publishOrderEvent(event: TrackingEvent): Promise<void> {
    const set = this.orderListeners.get(event.order_id);
    if (!set) return;
    for (const cb of set) {
      cb(event);
    }
  }

  async subscribeOrder(
    orderId: string,
    listener: TrackingEventListener
  ): Promise<() => Promise<void>> {
    let set = this.orderListeners.get(orderId);
    if (!set) {
      set = new Set();
      this.orderListeners.set(orderId, set);
    }
    set.add(listener);
    return async () => {
      const current = this.orderListeners.get(orderId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.orderListeners.delete(orderId);
    };
  }

  async notifyDispatchWorker(): Promise<void> {
    for (const cb of this.wakeListeners) {
      queueMicrotask(cb);
    }
  }

  async onDispatchWake(listener: DispatchWakeListener): Promise<() => Promise<void>> {
    this.wakeListeners.add(listener);
    return async () => {
      this.wakeListeners.delete(listener);
    };
  }

  getActiveSubscriberCount(): number {
    let count = 0;
    for (const set of this.orderListeners.values()) count += set.size;
    return count;
  }

  async close(): Promise<void> {
    this.orderListeners.clear();
    this.wakeListeners.clear();
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, number[]>();

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const cutoff = nowMs - windowMs;
    const hits = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);

    if (hits.length >= limit) {
      this.buckets.set(key, hits);
      return {
        allowed: false,
        limit,
        remaining: 0,
        reset_at_epoch_seconds: Math.ceil((hits[0] + windowMs) / 1000),
      };
    }

    hits.push(nowMs);
    this.buckets.set(key, hits);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - hits.length),
      reset_at_epoch_seconds: Math.ceil((nowMs + windowMs) / 1000),
    };
  }

  async close(): Promise<void> {
    this.buckets.clear();
  }
}

export class MemoryTicketStore implements TicketStore {
  private readonly tickets = new Map<
    string,
    { payload: TrackingTicketPayload; expiresAtMs: number }
  >();

  private hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  async issue(
    payload: TrackingTicketPayload,
    ttlSeconds: number
  ): Promise<{ ticket: string; expires_at: string }> {
    const ticket = randomBytes(24).toString('base64url');
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    this.tickets.set(this.hash(ticket), { payload: { ...payload }, expiresAtMs });
    return { ticket, expires_at: new Date(expiresAtMs).toISOString() };
  }

  async consume(ticket: string): Promise<TrackingTicketPayload | null> {
    const key = this.hash(ticket);
    const entry = this.tickets.get(key);
    this.tickets.delete(key); // Single-use atomic consume
    if (!entry) return null;
    if (Date.now() > entry.expiresAtMs) return null;
    return { ...entry.payload };
  }

  async close(): Promise<void> {
    this.tickets.clear();
  }
}
