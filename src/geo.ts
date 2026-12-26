import { config } from './config.js';

export interface LatLng { lat: number; lng: number }

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function travelSeconds(a: LatLng, b: LatLng, speedKmh = config.eta.defaultSpeedKmh): number {
  const km = haversineKm(a, b) * config.eta.roadFactor;
  return Math.round((km / Math.max(5, speedKmh)) * 3600);
}

export function randomNear(c: LatLng, radiusKm: number): LatLng {
  const r = radiusKm * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  const dLat = (r / 111.32) * Math.cos(t);
  const dLng = (r / (111.32 * Math.cos((c.lat * Math.PI) / 180))) * Math.sin(t);
  return { lat: c.lat + dLat, lng: c.lng + dLng };
}

export function validLatLng(lat: unknown, lng: unknown): lat is number {
  return typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
