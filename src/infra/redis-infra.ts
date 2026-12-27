import { createHash, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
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

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';
const META_PREFIX = 'rider:meta:';
const ONLINE_PREFIX = 'rider:online:';
const ORDER_CHANNEL_PREFIX = 'track:order:';
const DISPATCH_WAKE_CHANNEL = 'dispatch:wake';

export class RedisGeoStore implements GeoStore {
  constructor(private readonly redis: Redis) {}

  async ping(): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      await this.redis.ping();
      return { ok: true, latency_ms: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async upsertRiderLocation(
    snapshot: RiderLocationSnapshot,
    offlineSeconds: number
  ): Promise<void> {
    const epochMs = Date.parse(snapshot.updated_at) || Date.now();
    const pipe = this.redis.pipeline();
    pipe.geoadd(GEO_KEY, snapshot.lng, snapshot.lat, snapshot.rider_id);
    pipe.zadd(SEEN_KEY, epochMs, snapshot.rider_id);
    pipe.set(`${ONLINE_PREFIX}${snapshot.rider_id}`, '1', 'EX', offlineSeconds);
    pipe.hset(`${META_PREFIX}${snapshot.rider_id}`, {
      lat: String(snapshot.lat),
      lng: String(snapshot.lng),
      heading: snapshot.heading === null ? '' : String(snapshot.heading),
      speed_kmh: snapshot.speed_kmh === null ? '' : String(snapshot.speed_kmh),
      accuracy_m: snapshot.accuracy_m === null ? '' : String(snapshot.accuracy_m),
      updated_at: snapshot.updated_at,
    });
    pipe.expire(`${META_PREFIX}${snapshot.rider_id}`, offlineSeconds * 3);
    await pipe.exec();
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
    const data = await this.redis.hgetall(`${META_PREFIX}${riderId}`);
    if (!data || !data.lat || !data.lng) return null;
    return {
      rider_id: riderId,
      lat: Number(data.lat),
      lng: Number(data.lng),
      heading: data.heading ? Number(data.heading) : null,
      speed_kmh: data.speed_kmh ? Number(data.speed_kmh) : null,
      accuracy_m: data.accuracy_m ? Number(data.accuracy_m) : null,
      updated_at: data.updated_at || new Date().toISOString(),
    };
  }

  async findNearbyRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    offlineSeconds: number
  ): Promise<NearbyRider[]> {
    // GEOSEARCH riders:geo FROMLONLAT lng lat BYRADIUS radiusKm km ASC COUNT limit WITHDIST WITHCOORD
    const raw = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(Math.max(limit * 2, 50)),
      'WITHDIST',
      'WITHCOORD'
    )) as Array<[string, string, [string, string]]>;

    if (!Array.isArray(raw) || raw.length === 0) return [];

    const cutoffMs = Date.now() - offlineSeconds * 1000;
    const ids = raw.map((entry) => entry[0]);
    const pipe = this.redis.pipeline();
    for (const id of ids) {
      pipe.zscore(SEEN_KEY, id);
    }
    const scores = await pipe.exec();

    const results: NearbyRider[] = [];
    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr, coord] = raw[i];
      const scoreVal = scores?.[i]?.[1];
      const seenMs = scoreVal ? Number(scoreVal) : 0;
      if (seenMs < cutoffMs) continue;
      results.push({
        rider_id: riderId,
        distance_km: Number(distStr),
        lng: Number(coord[0]),
        lat: Number(coord[1]),
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  async getStaleRiderIds(cutoffEpochMs: number): Promise<string[]> {
    return this.redis.zrangebyscore(SEEN_KEY, '-inf', String(cutoffEpochMs));
  }

  async removeRiders(riderIds: string[]): Promise<void> {
    if (riderIds.length === 0) return;
    const pipe = this.redis.pipeline();
    pipe.zrem(GEO_KEY, ...riderIds);
    pipe.zrem(SEEN_KEY, ...riderIds);
    for (const id of riderIds) {
      pipe.del(`${ONLINE_PREFIX}${id}`);
    }
    await pipe.exec();
  }

  async countOnlineRiders(offlineSeconds: number): Promise<number> {
    const cutoffMs = Date.now() - offlineSeconds * 1000;
    return this.redis.zcount(SEEN_KEY, String(cutoffMs), '+inf');
  }

  async getAllOnlineLocations(offlineSeconds: number): Promise<RiderLocationSnapshot[]> {
    const cutoffMs = Date.now() - offlineSeconds * 1000;
    const ids = await this.redis.zrangebyscore(SEEN_KEY, String(cutoffMs), '+inf');
    if (ids.length === 0) return [];
    const pipe = this.redis.pipeline();
    for (const id of ids) {
      pipe.hgetall(`${META_PREFIX}${id}`);
    }
    const res = await pipe.exec();
    const out: RiderLocationSnapshot[] = [];
    for (let i = 0; i < ids.length; i++) {
      const data = res?.[i]?.[1] as Record<string, string> | undefined;
      if (!data || !data.lat || !data.lng) continue;
      out.push({
        rider_id: ids[i],
        lat: Number(data.lat),
        lng: Number(data.lng),
        heading: data.heading ? Number(data.heading) : null,
        speed_kmh: data.speed_kmh ? Number(data.speed_kmh) : null,
        accuracy_m: data.accuracy_m ? Number(data.accuracy_m) : null,
        updated_at: data.updated_at || new Date().toISOString(),
      });
    }
    return out;
  }

  async close(): Promise<void> {
    // Connection lifecycle managed by caller
  }
}

export class RedisEventBus implements EventBus {
  private readonly orderListeners = new Map<string, Set<TrackingEventListener>>();
  private readonly wakeListeners = new Set<DispatchWakeListener>();
  private subscribedWake = false;

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis
  ) {
    this.sub.on('message', (channel: string, message: string) => {
      if (channel === DISPATCH_WAKE_CHANNEL) {
        for (const cb of this.wakeListeners) {
          cb();
        }
        return;
      }
      if (channel.startsWith(ORDER_CHANNEL_PREFIX)) {
        const orderId = channel.slice(ORDER_CHANNEL_PREFIX.length);
        const set = this.orderListeners.get(orderId);
        if (!set || set.size === 0) return;
        try {
          const event = JSON.parse(message) as TrackingEvent;
          for (const cb of set) {
            cb(event);
          }
        } catch {
          // Ignore malformed pub/sub message
        }
      }
    });
  }

  async publishOrderEvent(event: TrackingEvent): Promise<void> {
    await this.pub.publish(`${ORDER_CHANNEL_PREFIX}${event.order_id}`, JSON.stringify(event));
  }

  async subscribeOrder(
    orderId: string,
    listener: TrackingEventListener
  ): Promise<() => Promise<void>> {
    let set = this.orderListeners.get(orderId);
    const channel = `${ORDER_CHANNEL_PREFIX}${orderId}`;
    if (!set) {
      set = new Set();
      this.orderListeners.set(orderId, set);
      await this.sub.subscribe(channel);
    }
    set.add(listener);
    return async () => {
      const current = this.orderListeners.get(orderId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.orderListeners.delete(orderId);
        await this.sub.unsubscribe(channel);
      }
    };
  }

  async notifyDispatchWorker(): Promise<void> {
    await this.pub.publish(DISPATCH_WAKE_CHANNEL, '1');
  }

  async onDispatchWake(listener: DispatchWakeListener): Promise<() => Promise<void>> {
    if (!this.subscribedWake) {
      await this.sub.subscribe(DISPATCH_WAKE_CHANNEL);
      this.subscribedWake = true;
    }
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

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const windowStart = nowMs - windowMs;
    const redisKey = `rl:${key}`;
    const member = `${nowMs}-${Math.random().toString(36).slice(2, 10)}`;

    const pipe = this.redis.pipeline();
    pipe.zremrangebyscore(redisKey, '-inf', String(windowStart));
    pipe.zadd(redisKey, nowMs, member);
    pipe.zcard(redisKey);
    pipe.expire(redisKey, windowSeconds + 2);
    const res = await pipe.exec();

    const count = Number(res?.[2]?.[1] ?? 1);
    const allowed = count <= limit;
    if (!allowed) {
      await this.redis.zrem(redisKey, member);
    }
    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - Math.min(count, limit)),
      reset_at_epoch_seconds: Math.ceil((nowMs + windowMs) / 1000),
    };
  }

  async close(): Promise<void> {
    // Lifecycle managed by caller
  }
}

const TICKET_PREFIX = 'track:ticket:';

function hashTicket(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export class RedisTicketStore implements TicketStore {
  constructor(private readonly redis: Redis) {}

  async issue(
    payload: TrackingTicketPayload,
    ttlSeconds: number
  ): Promise<{ ticket: string; expires_at: string }> {
    const ticket = randomBytes(24).toString('base64url');
    const key = `${TICKET_PREFIX}${hashTicket(ticket)}`;
    await this.redis.set(key, JSON.stringify(payload), 'EX', ttlSeconds);
    return {
      ticket,
      expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }

  async consume(ticket: string): Promise<TrackingTicketPayload | null> {
    const key = `${TICKET_PREFIX}${hashTicket(ticket)}`;
    const raw = (await this.redis.call('GETDEL', key)) as string | null;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TrackingTicketPayload;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    // Lifecycle managed by caller
  }
}
