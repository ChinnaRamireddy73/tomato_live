import type { DataStore } from '../../db/interface.js';
import type { GeoStore } from '../../infra/interface.js';
import { round2, zoneKeyForLocation } from '../../lib/geo.js';
import type { LatLng } from '../../types/domain.js';

export interface ZoneSurgeSnapshot {
  zone: string;
  demand_orders: number;
  supply_riders: number;
  ratio: number;
  surge_multiplier: number;
}

/**
 * Computes surge multiplier from live zone demand (unfulfilled ACCEPTED/READY orders)
 * versus live zone supply (online riders within the same ~3km grid bucket).
 */
export function calculateMultiplier(demand: number, supply: number): number {
  if (demand <= 2) return 1.0;
  const effectiveSupply = Math.max(1, supply);
  const ratio = demand / effectiveSupply;
  if (ratio <= 1.0) return 1.0;
  if (ratio <= 1.5) return 1.15;
  if (ratio <= 2.5) return 1.3;
  if (ratio <= 4.0) return 1.5;
  if (ratio <= 6.0) return 1.8;
  return 2.2;
}

export class SurgeService {
  constructor(
    private readonly store: DataStore,
    private readonly geo: GeoStore,
    private readonly offlineSeconds: number,
    private readonly enabled: boolean
  ) {}

  async getAllZones(): Promise<ZoneSurgeSnapshot[]> {
    const [activeOrders, onlineLocs] = await Promise.all([
      this.store.listOrders({ statuses: ['ACCEPTED', 'READY'], limit: 1000 }),
      this.geo.getAllOnlineLocations(this.offlineSeconds),
    ]);

    const demandByZone = new Map<string, number>();
    const supplyByZone = new Map<string, number>();

    for (const o of activeOrders) {
      if (o.status === 'READY' && o.rider_id) continue;
      const z = zoneKeyForLocation({ lat: o.pickup_lat, lng: o.pickup_lng });
      demandByZone.set(z, (demandByZone.get(z) ?? 0) + 1);
    }

    for (const loc of onlineLocs) {
      const z = zoneKeyForLocation({ lat: loc.lat, lng: loc.lng });
      supplyByZone.set(z, (supplyByZone.get(z) ?? 0) + 1);
    }

    const allZones = new Set([...demandByZone.keys(), ...supplyByZone.keys()]);
    const snapshots: ZoneSurgeSnapshot[] = [];
    for (const zone of allZones) {
      const demand = demandByZone.get(zone) ?? 0;
      const supply = supplyByZone.get(zone) ?? 0;
      const ratio = round2(demand / Math.max(1, supply));
      const mult = this.enabled ? calculateMultiplier(demand, supply) : 1.0;
      snapshots.push({
        zone,
        demand_orders: demand,
        supply_riders: supply,
        ratio,
        surge_multiplier: mult,
      });
    }
    snapshots.sort(
      (a, b) => b.surge_multiplier - a.surge_multiplier || b.demand_orders - a.demand_orders
    );
    return snapshots;
  }

  async getSurgeForLocation(location: LatLng): Promise<ZoneSurgeSnapshot> {
    const zone = zoneKeyForLocation(location);
    if (!this.enabled) {
      return { zone, demand_orders: 0, supply_riders: 0, ratio: 0, surge_multiplier: 1.0 };
    }
    const zones = await this.getAllZones();
    return (
      zones.find((z) => z.zone === zone) ?? {
        zone,
        demand_orders: 0,
        supply_riders: 0,
        ratio: 0,
        surge_multiplier: 1.0,
      }
    );
  }
}
