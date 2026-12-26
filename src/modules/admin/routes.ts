import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth } from '../../auth.js';
import { q } from '../../db.js';
import { redis } from '../../redis.js';
import { analyzeDelay } from '../support/delays.js';
import { onlineRiderIds } from '../riders/locationStore.js';

export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/admin/delays', {
    preHandler: auth('admin'),
    schema: {
      tags: ['admin'], summary: 'Ops view: active (or recent) orders classified by delay reason',
      security: [{ bearer: [] }],
      querystring: Type.Object({ include_delivered_minutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 1440, default: 0 })) }),
    },
  }, async (req) => {
    const { include_delivered_minutes = 0 } = req.query as { include_delivered_minutes?: number };
    const rows = (await q(
      `SELECT * FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
          OR (status='DELIVERED' AND delivered_at > now() - make_interval(mins => $1))
        ORDER BY created_at LIMIT 2000`, [include_delivered_minutes])).rows;
    const analyses = await Promise.all(rows.map((r) => analyzeDelay(r)));
    const byReason: Record<string, number> = {};
    for (const a of analyses) for (const r of a.reasons) byReason[r.code] = (byReason[r.code] ?? 0) + 1;
    const delayed = analyses.filter((a) => a.is_delayed);
    return {
      orders_considered: analyses.length,
      delayed: delayed.length,
      by_reason: byReason,
      by_primary_reason: delayed.reduce<Record<string, number>>((m, a) => { const k = a.primary_reason ?? 'UNCLASSIFIED'; m[k] = (m[k] ?? 0) + 1; return m; }, {}),
      orders: analyses.filter((a) => a.is_delayed || a.reasons.length),
    };
  });

  app.get('/api/admin/invariants', {
    preHandler: auth('admin'),
    schema: { tags: ['admin'], summary: 'Live safety checks: double assignment, capacity, load accounting', security: [{ bearer: [] }] },
  }, async () => {
    const multiAccepted = (await q("SELECT order_id, count(*)::int n FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*) > 1")).rows;
    const multiPending = (await q("SELECT order_id, count(*)::int n FROM offers WHERE status='PENDING' GROUP BY order_id HAVING count(*) > 1")).rows;
    const overCapacity = (await q('SELECT id, load, capacity FROM riders WHERE load > capacity')).rows;
    const loadMismatch = (await q(
      `SELECT r.id, r.load, (COALESCE(a.n,0) + COALESCE(p.n,0))::int AS expected FROM riders r
         LEFT JOIN (SELECT rider_id, count(*) n FROM orders WHERE status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id) a ON a.rider_id = r.id
         LEFT JOIN (SELECT rider_id, count(*) n FROM offers WHERE status='PENDING' GROUP BY rider_id) p ON p.rider_id = r.id
        WHERE r.load <> COALESCE(a.n,0) + COALESCE(p.n,0)`)).rows;
    const riderMismatch = (await q(
      `SELECT o.id FROM orders o JOIN offers f ON f.order_id=o.id AND f.status='ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id`)).rows;
    const counts = (await q('SELECT status, count(*)::int n FROM orders GROUP BY status')).rows;
    const ok = !multiAccepted.length && !multiPending.length && !overCapacity.length && !loadMismatch.length && !riderMismatch.length;
    return {
      ok,
      orders_with_multiple_accepted_offers: multiAccepted,
      orders_with_multiple_pending_offers: multiPending,
      riders_over_capacity: overCapacity,
      rider_load_mismatches: loadMismatch,
      order_rider_mismatches: riderMismatch,
      orders_by_status: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    };
  });

  app.get('/api/admin/stats', {
    preHandler: auth('admin'),
    schema: { tags: ['admin'], summary: 'Fleet and surge snapshot', security: [{ bearer: [] }] },
  }, async () => {
    const online = await onlineRiderIds();
    const surge = await redis.get('surge:current');
    const offers = (await q('SELECT status, count(*)::int n FROM offers GROUP BY status')).rows;
    return {
      riders_online: online.length,
      surge: surge ? JSON.parse(surge) : { multiplier: 1 },
      offers_by_status: Object.fromEntries(offers.map((o) => [o.status, o.n])),
    };
  });
}
