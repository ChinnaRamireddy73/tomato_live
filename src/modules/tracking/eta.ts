import { roadDistanceKm, round2 } from '../../lib/geo.js';
import type { EtaEstimate, OrderRecord, RiderLocationSnapshot } from '../../types/domain.js';

const BASELINE_CITY_SPEED_KMH = 22;
const DEFAULT_PREP_SECONDS = 600; // Fallback only when restaurant record is unavailable
const PICKUP_HANDOFF_SECONDS = 90;
const AVG_RIDER_PICKUP_KM = 1.8;

export interface EtaOptions {
  /** Configured average preparation duration in seconds from the restaurant profile. */
  prepSeconds?: number;
  nowMs?: number;
}

function effectiveSpeedKmh(
  riderSpeedKmh: number | null | undefined,
  surgeMultiplier: number
): number {
  const raw =
    riderSpeedKmh && riderSpeedKmh >= 5
      ? Math.min(55, Math.max(10, riderSpeedKmh))
      : BASELINE_CITY_SPEED_KMH;
  const congestionFactor = 1 + Math.max(0, surgeMultiplier - 1) * 0.25;
  return raw / congestionFactor;
}

function secondsForDistance(distanceKm: number, speedKmh: number): number {
  if (distanceKm <= 0.02) return 30;
  return Math.max(30, Math.round((distanceKm / speedKmh) * 3600));
}

export function estimateOrderEta(
  order: OrderRecord,
  riderLocation: RiderLocationSnapshot | null,
  optionsOrNowMs?: number | EtaOptions
): EtaEstimate {
  const nowMs =
    typeof optionsOrNowMs === 'number' ? optionsOrNowMs : (optionsOrNowMs?.nowMs ?? Date.now());
  const prepSeconds =
    typeof optionsOrNowMs === 'object' && optionsOrNowMs?.prepSeconds !== undefined
      ? optionsOrNowMs.prepSeconds
      : DEFAULT_PREP_SECONDS;

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff = { lat: order.dropoff_lat, lng: order.dropoff_lng };
  const speed = effectiveSpeedKmh(riderLocation?.speed_kmh, order.surge_multiplier);

  if (order.status === 'DELIVERED') {
    return {
      eta_seconds: 0,
      eta_at: new Date(nowMs).toISOString(),
      distance_remaining_km: 0,
      phase: 'COMPLETED',
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      eta_seconds: 0,
      eta_at: new Date(nowMs).toISOString(),
      distance_remaining_km: 0,
      phase: 'CANCELLED',
    };
  }

  const deliveryLegKm = roadDistanceKm(pickup, dropoff);
  const deliveryLegSec = secondsForDistance(deliveryLegKm, speed);

  if (order.status === 'PLACED' || order.status === 'ACCEPTED') {
    const startMs = order.accepted_at ? Date.parse(order.accepted_at) : Date.parse(order.placed_at);
    const elapsedSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
    const remainingPrep = Math.max(60, prepSeconds - elapsedSec);
    const estPickupSec = secondsForDistance(AVG_RIDER_PICKUP_KM, speed);
    const total = remainingPrep + estPickupSec + PICKUP_HANDOFF_SECONDS + deliveryLegSec;
    return {
      eta_seconds: total,
      eta_at: new Date(nowMs + total * 1000).toISOString(),
      distance_remaining_km: round2(AVG_RIDER_PICKUP_KM + deliveryLegKm),
      phase: 'PREPARING',
    };
  }

  if (order.status === 'READY' && !order.rider_id) {
    const estPickupSec = secondsForDistance(AVG_RIDER_PICKUP_KM, speed);
    const waitBuffer = 90;
    const total = waitBuffer + estPickupSec + PICKUP_HANDOFF_SECONDS + deliveryLegSec;
    return {
      eta_seconds: total,
      eta_at: new Date(nowMs + total * 1000).toISOString(),
      distance_remaining_km: round2(AVG_RIDER_PICKUP_KM + deliveryLegKm),
      phase: 'AWAITING_RIDER',
    };
  }

  if (order.status === 'READY' && order.rider_id) {
    const riderPos = riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : pickup;
    const toPickupKm = roadDistanceKm(riderPos, pickup);
    const toPickupSec = secondsForDistance(toPickupKm, speed);
    const total = toPickupSec + PICKUP_HANDOFF_SECONDS + deliveryLegSec;
    return {
      eta_seconds: total,
      eta_at: new Date(nowMs + total * 1000).toISOString(),
      distance_remaining_km: round2(toPickupKm + deliveryLegKm),
      phase: 'TO_PICKUP',
    };
  }

  // PICKED_UP: rider heading directly to customer
  const riderPos = riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : pickup;
  const remainingKm = roadDistanceKm(riderPos, dropoff);
  const etaSeconds = secondsForDistance(remainingKm, speed);
  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    distance_remaining_km: round2(remainingKm),
    phase: 'TO_DROPOFF',
  };
}
