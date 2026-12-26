import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { auth } from '../../auth.js';
import { q } from '../../db.js';
import { redis, keys } from '../../redis.js';
import { onlineRiderIds } from '../riders/locationStore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// works from src/ (tsx) and dist/src/ (built): the page lives next to the source
// the build copies these next to the compiled file
const pages = new Map<string, string>();
function page(name: string) {
  if (!pages.has(name) || process.env.NODE_ENV !== 'production') {
    pages.set(name, readFileSync(path.join(here, name), 'utf8'));
  }
  return pages.get(name)!;
}

export async function demoRoutes(app: FastifyInstance) {
  app.get('/demo', { schema: { hide: true } }, async (_req, reply) => reply.type('text/html').send(page('demo.html')));
  app.get('/app', { schema: { hide: true } }, async (_req, reply) => reply.type('text/html').send(page('app.html')));

  app.get('/api/admin/map', {
    preHandler: auth('admin'),
    schema: { tags: ['admin'], summary: 'Live map snapshot: online riders and active orders', security: [{ bearer: [] }] },
  }, async () => {
    const ids = await onlineRiderIds();
    const pipe = redis.pipeline();
    for (const id of ids) pipe.hmget(keys.riderLoc(id), 'lat', 'lng');
    const locs = (await pipe.exec()) ?? [];
    const loads = ids.length ? (await q('SELECT id, load, capacity FROM riders WHERE id = ANY($1::uuid[])', [ids])).rows : [];
    const loadById = new Map(loads.map((r) => [r.id, r]));
    const riders = ids.map((id, i) => {
      const [lat, lng] = (locs[i]?.[1] as string[]) ?? [];
      const l = loadById.get(id);
      return { id, lat: Number(lat), lng: Number(lng), load: l?.load ?? 0, capacity: l?.capacity ?? 2 };
    }).filter((r) => Number.isFinite(r.lat));
    const orders = (await q(
      `SELECT id, status, rider_id, dispatch_status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders
        WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP') OR (status='DELIVERED' AND delivered_at > now() - interval '5 seconds')
        LIMIT 2000`)).rows;
    const counts = (await q(
      `SELECT status, count(*)::int n FROM orders WHERE created_at > now() - interval '30 minutes' GROUP BY status`)).rows;
    const offers = (await q(
      `SELECT status, count(*)::int n FROM offers WHERE created_at > now() - interval '30 minutes' GROUP BY status`)).rows;
    const surge = await redis.get('surge:current');
    return {
      riders, orders,
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      offers: Object.fromEntries(offers.map((c) => [c.status, c.n])),
      surge: surge ? JSON.parse(surge) : { multiplier: 1 },
    };
  });
}
