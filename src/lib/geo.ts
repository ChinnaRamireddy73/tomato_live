import type { LatLng } from '../types/domain.js';

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;

/**
 * Great-circle distance between two coordinates in kilometers.
 */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Road-adjusted distance estimate (urban Manhattan/street detour factor).
 */
export function roadDistanceKm(a: LatLng, b: LatLng, roadFactor = 1.3): number {
  return haversineKm(a, b) * roadFactor;
}

/**
 * Approximate ~3km x 3km zone bucket key for surge pricing & dispatch prioritization.
 */
export function zoneKeyForLocation(loc: LatLng, gridDegrees = 0.03): string {
  const latBucket = Math.floor(loc.lat / gridDegrees);
  const lngBucket = Math.floor(loc.lng / gridDegrees);
  return `z:${latBucket}:${lngBucket}`;
}

/**
 * Linear interpolation helper for simulators or ETA waypoints.
 */
export function interpolateLatLng(from: LatLng, to: LatLng, t: number): LatLng {
  const clamped = Math.max(0, Math.min(1, t));
  return {
    lat: from.lat + (to.lat - from.lat) * clamped,
    lng: from.lng + (to.lng - from.lng) * clamped,
  };
}

/**
 * Offset a coordinate by meters north/east (small local tangent approximation).
 */
export function offsetLatLng(origin: LatLng, northMeters: number, eastMeters: number): LatLng {
  const dLat = northMeters / 111_320;
  const dLng = eastMeters / (111_320 * Math.cos(origin.lat * DEG_TO_RAD));
  return {
    lat: Number((origin.lat + dLat).toFixed(6)),
    lng: Number((origin.lng + dLng).toFixed(6)),
  };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
