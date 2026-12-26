import { redis, keys } from '../../redis.js';
import { config } from '../../config.js';
import { haversineKm, type LatLng } from '../../geo.js';

export interface RiderLocation extends LatLng {
  rider_id: string;
  at: string;
  age_seconds: number;
  online: boolean;
  speed_kmh: number;
  heading?: number;
}

// Pings only touch Redis, never Postgres.
export async function writeLocation(riderId: string, p: { lat: number; lng: number; heading?: number; speed_kmh?: number }) {
  const now = Date.now();
  const prev = await redis.hmget(keys.riderLoc(riderId), 'lat', 'lng', 'ts', 'spd');
  let spd = Number(prev[3]) || config.eta.defaultSpeedKmh;
  if (prev[0] && prev[2]) {
    const dt = (now - Number(prev[2])) / 1000;
    if (dt >= 1 && dt <= 60) {
      const observed = (haversineKm({ lat: Number(prev[0]), lng: Number(prev[1]) }, p) / dt) * 3600;
      // ignore near-stationary pings, e.g. waiting at the restaurant
      if (observed > 3) spd = 0.3 * Math.min(observed, 60) + 0.7 * spd;
    }
  }
  if (typeof p.speed_kmh === 'number' && p.speed_kmh > 3) spd = 0.5 * p.speed_kmh + 0.5 * spd;
  spd = Math.max(10, Math.min(45, spd));

  const fields: Record<string, string> = { lat: String(p.lat), lng: String(p.lng), ts: String(now), spd: spd.toFixed(1) };
  if (typeof p.heading === 'number') fields.hdg = String(p.heading);
  const res = await redis
    .multi()
    .geoadd(keys.geo, p.lng, p.lat, riderId)
    .hset(keys.riderLoc(riderId), fields)
    .zadd(keys.lastSeen, now, riderId)
    .smembers(keys.riderOrders(riderId))
    .exec();
  const activeOrders = (res?.[3]?.[1] as string[]) ?? [];
  return { at: now, speed_kmh: spd, activeOrders };
}

export async function getLocation(riderId: string): Promise<RiderLocation | null> {
  const h = await redis.hgetall(keys.riderLoc(riderId));
  if (!h || !h.lat) return null;
  const ts = Number(h.ts);
  const age = (Date.now() - ts) / 1000;
  return {
    rider_id: riderId,
    lat: Number(h.lat),
    lng: Number(h.lng),
    at: new Date(ts).toISOString(),
    age_seconds: Math.round(age),
    online: age <= config.riders.offlineAfterSeconds,
    speed_kmh: Number(h.spd) || config.eta.defaultSpeedKmh,
    heading: h.hdg !== undefined ? Number(h.hdg) : undefined,
  };
}

export async function nearbyOnlineRiders(center: LatLng, radiusKm: number, limit: number) {
  const raw = (await redis.call(
    'GEOSEARCH', keys.geo, 'FROMLONLAT', String(center.lng), String(center.lat),
    'BYRADIUS', String(radiusKm), 'km', 'ASC', 'COUNT', String(limit), 'WITHDIST',
  )) as [string, string][];
  if (!raw.length) return [];
  const ids = raw.map((r) => r[0]);
  const seen = (await redis.call('ZMSCORE', keys.lastSeen, ...ids)) as (string | null)[];
  const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
  return raw
    .map(([id, d], i) => ({ id, distanceKm: Number(d), lastSeen: Number(seen[i] ?? 0) }))
    .filter((r) => r.lastSeen >= cutoff);
}

export async function sweepOffline(): Promise<string[]> {
  const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
  const stale = await redis.zrangebyscore(keys.lastSeen, '-inf', String(cutoff), 'LIMIT', 0, 1000);
  if (!stale.length) return [];
  await redis.multi().zrem(keys.geo, ...stale).zrem(keys.lastSeen, ...stale).exec();
  return stale;
}

export async function isOnline(riderId: string): Promise<boolean> {
  const s = await redis.zscore(keys.lastSeen, riderId);
  return !!s && Number(s) >= Date.now() - config.riders.offlineAfterSeconds * 1000;
}

export async function onlineRiderIds(): Promise<string[]> {
  const cutoff = Date.now() - config.riders.offlineAfterSeconds * 1000;
  return redis.zrangebyscore(keys.lastSeen, String(cutoff), '+inf');
}
