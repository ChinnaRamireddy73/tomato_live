import { haversineKm } from '../../lib/geo.js';
import type { OrderRecord } from '../../types/domain.js';

export interface BatchEvaluation {
  compatible: boolean;
  batch_order_id: string | null;
  pickup_detour_km: number;
  dropoff_detour_km: number;
  bonus_score: number;
}

/**
 * Evaluates whether a candidate order can be efficiently batched onto a rider
 * who already carries 1 active order (same route corridor, minimal detour).
 */
export function evaluateBatchCompatibility(params: {
  existingOrders: OrderRecord[];
  candidateOrder: OrderRecord;
  maxPickupDetourKm: number;
  maxDropoffDetourKm: number;
}): BatchEvaluation {
  const { existingOrders, candidateOrder, maxPickupDetourKm, maxDropoffDetourKm } = params;

  if (existingOrders.length === 0) {
    return {
      compatible: false,
      batch_order_id: null,
      pickup_detour_km: 0,
      dropoff_detour_km: 0,
      bonus_score: 0,
    };
  }

  // Only batch 2 orders per route
  if (existingOrders.length >= 2) {
    return {
      compatible: false,
      batch_order_id: null,
      pickup_detour_km: Infinity,
      dropoff_detour_km: Infinity,
      bonus_score: 0,
    };
  }

  const base = existingOrders[0];
  const pickupDetourKm = haversineKm(
    { lat: base.pickup_lat, lng: base.pickup_lng },
    { lat: candidateOrder.pickup_lat, lng: candidateOrder.pickup_lng }
  );
  const dropoffDetourKm = haversineKm(
    { lat: base.dropoff_lat, lng: base.dropoff_lng },
    { lat: candidateOrder.dropoff_lat, lng: candidateOrder.dropoff_lng }
  );

  const compatible = pickupDetourKm <= maxPickupDetourKm && dropoffDetourKm <= maxDropoffDetourKm;

  if (!compatible) {
    return {
      compatible: false,
      batch_order_id: null,
      pickup_detour_km: pickupDetourKm,
      dropoff_detour_km: dropoffDetourKm,
      bonus_score: 0,
    };
  }

  // Lower score is better; give a strong bonus when pickups and dropoffs are very close
  const closeness =
    1 - Math.min(1, (pickupDetourKm + dropoffDetourKm) / (maxPickupDetourKm + maxDropoffDetourKm));
  return {
    compatible: true,
    batch_order_id: base.id,
    pickup_detour_km: pickupDetourKm,
    dropoff_detour_km: dropoffDetourKm,
    bonus_score: 0.4 + closeness * 0.6,
  };
}
