import { q, tx } from '../../db.js';
import { redis, keys } from '../../redis.js';
import { config } from '../../config.js';
import { Errors } from '../../errors.js';
import { publishOrder, publishRider, recordEvent } from '../../events.js';
import { enqueueDispatch, enqueueOfferTimeout } from '../../queue.js';
import { haversineKm } from '../../geo.js';
import { nearbyOnlineRiders, getLocation } from '../riders/locationStore.js';
import { releaseRider } from '../orders/service.js';
import { orderView, type OrderRow } from '../orders/view.js';

// Lock order everywhere: orders row -> offers row -> riders row.

type Candidate = { id: string; distanceKm: number; score: number; batchWith?: string };

async function surgeInfo(): Promise<{ multiplier: number }> {
  const s = await redis.get('surge:current');
  return s ? JSON.parse(s) : { multiplier: 1 };
}

async function rankCandidates(o: OrderRow): Promise<Candidate[]> {
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const radii = config.dispatch.radiiKm;
  const surge = await surgeInfo();
  // start one ring wider during surge
  const ring = Math.min(radii.length - 1, Math.floor(o.dispatch_attempts / 2) + (surge.multiplier > 1.2 ? 1 : 0));
  const near = await nearbyOnlineRiders(pickup, radii[ring], config.dispatch.candidateLimit);
  if (!near.length) return [];
  const ids = near.map((n) => n.id);

  const ok = await q<{ id: string }>(
    `SELECT r.id FROM riders r
      WHERE r.id = ANY($1::uuid[]) AND r.load < r.capacity
        AND NOT EXISTS (
          SELECT 1 FROM offers f WHERE f.order_id = $2 AND f.rider_id = r.id
             AND (f.status = 'REJECTED' OR (f.status = 'EXPIRED' AND f.created_at > now() - interval '2 minutes')))`,
    [ids, o.id],
  );
  const eligible = new Set(ok.rows.map((r) => r.id));

  // batching: prefer a rider already going to (nearly) the same restaurant
  const held = await q<{ rider_id: string; id: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number }>(
    `SELECT rider_id, id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders
      WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`, [ids]);
  const batchable = new Map<string, string>();
  for (const h of held.rows) {
    const pk = haversineKm(pickup, { lat: h.pickup_lat, lng: h.pickup_lng });
    const dr = haversineKm({ lat: o.dropoff_lat, lng: o.dropoff_lng }, { lat: h.dropoff_lat, lng: h.dropoff_lng });
    if (pk <= config.dispatch.batchPickupKm && dr <= config.dispatch.batchDropoffKm) batchable.set(h.rider_id, h.id);
  }

  return near
    .filter((n) => eligible.has(n.id))
    .map((n) => ({
      id: n.id,
      distanceKm: n.distanceKm,
      batchWith: batchable.get(n.id),
      score: batchable.has(n.id) ? n.distanceKm * 0.25 : n.distanceKm,
    }))
    .sort((a, b) => a.score - b.score);
}

export async function dispatchOrder(orderId: string): Promise<string> {
  const o = (await q('SELECT * FROM orders WHERE id = $1', [orderId])).rows[0] as OrderRow | undefined;
  if (!o || o.status !== 'READY' || o.rider_id) return 'not_dispatchable';
  if ((await q("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId])).rowCount) return 'offer_outstanding';

  const candidates = await rankCandidates(o);
  for (const cand of candidates) {
    const res = await tx(async (c) => {
      const cur = (await c.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
      if (!cur || cur.status !== 'READY' || cur.rider_id) return { done: 'not_dispatchable' as const };
      if ((await c.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId])).rowCount) {
        return { done: 'offer_outstanding' as const };
      }
      // fails if the rider filled up in the meantime
      const r = await c.query('UPDATE riders SET load = load + 1 WHERE id=$1 AND load < capacity RETURNING id', [cand.id]);
      if (!r.rowCount) return { done: null };
      const offer = (await c.query(
        `INSERT INTO offers (order_id, rider_id, status, distance_km, batched_with, expires_at)
         VALUES ($1,$2,'PENDING',$3,$4, now() + make_interval(secs => $5)) RETURNING *`,
        [orderId, cand.id, cand.distanceKm, cand.batchWith ?? null, config.dispatch.offerTtlSeconds],
      )).rows[0];
      await c.query(
        "UPDATE orders SET dispatch_status='OFFERED', dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = now(), updated_at = now() WHERE id=$1",
        [orderId],
      );
      await recordEvent(c, orderId, 'OFFER_SENT', { offer_id: offer.id, rider_id: cand.id, distance_km: round(cand.distanceKm), batched_with: cand.batchWith ?? null });
      return { offer };
    });
    if ('offer' in res && res.offer) {
      const offer = res.offer;
      await enqueueOfferTimeout(offer.id, config.dispatch.offerTtlSeconds * 1000 + 200);
      await publishRider(cand.id, 'offer', offerPayload(offer, o));
      await publishOrder(orderId, 'dispatch', { order_id: orderId, dispatch_status: 'OFFERED' });
      return 'offered';
    }
    if (res.done) return res.done;
  }

  await q(
    `UPDATE orders SET dispatch_status='SEARCHING', dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = now()
      WHERE id=$1 AND status='READY' AND rider_id IS NULL`, [orderId]);
  await publishOrder(orderId, 'dispatch', { order_id: orderId, dispatch_status: 'SEARCHING' });
  return 'no_rider';
}

function offerPayload(offer: any, o: OrderRow) {
  return {
    offer_id: offer.id,
    order_id: offer.order_id,
    status: offer.status,
    expires_at: new Date(offer.expires_at).toISOString(),
    distance_km: offer.distance_km == null ? null : round(offer.distance_km),
    batched_with: offer.batched_with,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    total: Number(o.total),
  };
}

export async function listOffers(riderId: string) {
  const r = await q(
    `SELECT f.*, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`, [riderId]);
  return r.rows.map((f) => offerPayload(f, f));
}

export async function expireOffer(offerId: string): Promise<'expired' | 'not_pending' | 'not_due'> {
  const pre = (await q('SELECT order_id FROM offers WHERE id=$1', [offerId])).rows[0];
  if (!pre) return 'not_pending';
  const out = await tx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [pre.order_id]);
    const f = (await c.query('SELECT *, expires_at <= now() AS due FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
    if (f.status !== 'PENDING') return 'not_pending' as const;
    if (!f.due) return 'not_due' as const;
    await c.query("UPDATE offers SET status='EXPIRED', responded_at=now() WHERE id=$1", [offerId]);
    await releaseRider(c, f.rider_id);
    await c.query("UPDATE orders SET dispatch_status='SEARCHING' WHERE id=$1 AND status='READY' AND rider_id IS NULL", [f.order_id]);
    await recordEvent(c, f.order_id, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: f.rider_id });
    return 'expired' as const;
  });
  if (out === 'expired') await enqueueDispatch(pre.order_id, 'offer_expired');
  return out;
}

async function lockOffer(riderId: string, offerId: string) {
  const pre = (await q('SELECT order_id, rider_id FROM offers WHERE id=$1', [offerId])).rows[0];
  if (!pre || pre.rider_id !== riderId) throw Errors.notFound('Offer');
  return pre.order_id as string;
}

export async function acceptOffer(riderId: string, offerId: string) {
  const orderId = await lockOffer(riderId, offerId);
  const result = await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0] as OrderRow;
    const f = (await c.query('SELECT *, expires_at <= now() AS due FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
    if (f.status === 'ACCEPTED') return { kind: 'already' as const, o };
    if (f.status === 'EXPIRED') return { kind: 'expired' as const };
    if (f.status !== 'PENDING') return { kind: 'closed' as const, status: f.status };
    if (f.due) {
      // timer job hasn't run yet; expire it here so a late accept never wins
      await c.query("UPDATE offers SET status='EXPIRED', responded_at=now() WHERE id=$1", [offerId]);
      await releaseRider(c, riderId);
      await c.query("UPDATE orders SET dispatch_status='SEARCHING' WHERE id=$1 AND status='READY' AND rider_id IS NULL", [orderId]);
      await recordEvent(c, orderId, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: riderId, late_accept: true });
      return { kind: 'late' as const };
    }
    if (o.status !== 'READY' || o.rider_id) {
      // shouldn't happen
      await c.query("UPDATE offers SET status='CANCELLED', responded_at=now() WHERE id=$1", [offerId]);
      await releaseRider(c, riderId);
      return { kind: 'closed' as const, status: 'ORDER_UNAVAILABLE' };
    }
    await c.query("UPDATE offers SET status='ACCEPTED', responded_at=now() WHERE id=$1", [offerId]);
    let batchId: string | null = null;
    if (f.batched_with) {
      const other = (await c.query("SELECT id, batch_id FROM orders WHERE id=$1 AND rider_id=$2 AND status='READY'", [f.batched_with, riderId])).rows[0];
      if (other) {
        batchId = other.batch_id ?? other.id;
        await c.query('UPDATE orders SET batch_id=$1 WHERE id=$2', [batchId, other.id]);
      }
    }
    const row = (await c.query(
      `UPDATE orders SET rider_id=$2, dispatch_status='ASSIGNED', assigned_at=now(), updated_at=now(), batch_id=$3
        WHERE id=$1 AND rider_id IS NULL RETURNING *`, [orderId, riderId, batchId])).rows[0] as OrderRow;
    await recordEvent(c, orderId, 'RIDER_ASSIGNED', { offer_id: offerId, rider_id: riderId, batch_id: batchId }, { role: 'rider', id: riderId });
    return { kind: 'accepted' as const, o: row };
  });

  switch (result.kind) {
    case 'late':
      await enqueueDispatch(orderId, 'late_accept');
      throw Errors.gone('OFFER_EXPIRED', 'The offer window closed before you accepted; the order is being offered to another rider');
    case 'expired':
      throw Errors.gone('OFFER_EXPIRED', 'This offer has expired');
    case 'closed':
      throw Errors.conflict('OFFER_NOT_PENDING', `This offer is no longer open (${result.status})`);
    case 'already':
    case 'accepted': {
      const o = result.o;
      if (result.kind === 'accepted') {
        await redis.multi()
          .sadd(keys.riderOrders(riderId), orderId)
          .hset(keys.orderGeo(orderId), {
            pickup_lat: o.pickup_lat, pickup_lng: o.pickup_lng, dropoff_lat: o.dropoff_lat, dropoff_lng: o.dropoff_lng,
            status: o.status, prep_minutes: o.prep_minutes ?? '', rider_id: riderId,
          })
          .exec();
      }
      const view = await orderView(o);
      if (result.kind === 'accepted') {
        await publishOrder(orderId, 'rider_assigned', { order_id: orderId, rider_id: riderId, rider: view.rider, eta: view.eta, batch_id: view.batch_id });
      }
      return { offer_id: offerId, status: 'ACCEPTED', order: view };
    }
  }
}

export async function rejectOffer(riderId: string, offerId: string) {
  const orderId = await lockOffer(riderId, offerId);
  const ok = await tx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const f = (await c.query('SELECT status FROM offers WHERE id=$1 FOR UPDATE', [offerId])).rows[0];
    if (f.status !== 'PENDING') return false;
    await c.query("UPDATE offers SET status='REJECTED', responded_at=now() WHERE id=$1", [offerId]);
    await releaseRider(c, riderId);
    await c.query("UPDATE orders SET dispatch_status='SEARCHING' WHERE id=$1 AND status='READY' AND rider_id IS NULL", [orderId]);
    await recordEvent(c, orderId, 'OFFER_REJECTED', { offer_id: offerId, rider_id: riderId }, { role: 'rider', id: riderId });
    return true;
  });
  if (!ok) throw Errors.conflict('OFFER_NOT_PENDING', 'This offer is no longer open');
  await enqueueDispatch(orderId, 'offer_rejected');
  return { offer_id: offerId, status: 'REJECTED' };
}

// Runs every couple of seconds: catches lost timer jobs and re-queues orders still waiting for a rider.
export async function reconcile() {
  const overdue = await q("SELECT id FROM offers WHERE status='PENDING' AND expires_at < now() - interval '1 second' LIMIT 200");
  for (const r of overdue.rows) await expireOffer(r.id).catch(() => {});

  const waiting = await tx(async (c) => {
    const rows = (await c.query(
      `SELECT o.id FROM orders o
        WHERE o.status='READY' AND o.rider_id IS NULL
          AND (o.last_dispatch_at IS NULL OR o.last_dispatch_at < now() - make_interval(secs => $1))
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
        ORDER BY o.ready_at
        LIMIT 500
        FOR UPDATE OF o SKIP LOCKED`, [config.dispatch.retryDelayMs / 1000])).rows;
    if (rows.length) await c.query('UPDATE orders SET last_dispatch_at = now() WHERE id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
    return rows.map((r) => r.id as string);
  });
  for (const id of waiting) await enqueueDispatch(id, 'reconcile');
  return { expired: overdue.rowCount ?? 0, requeued: waiting.length };
}

export async function computeSurge(onlineIds: string[]) {
  const demand = Number((await q("SELECT count(*) AS n FROM orders WHERE status IN ('ACCEPTED','READY') AND rider_id IS NULL")).rows[0].n);
  const supply = onlineIds.length
    ? Number((await q('SELECT COALESCE(sum(capacity - load),0) AS n FROM riders WHERE id = ANY($1::uuid[])', [onlineIds])).rows[0].n)
    : 0;
  const ratio = demand / Math.max(1, supply);
  const multiplier = ratio <= 1 ? 1 : Math.min(2, Math.round((1 + 0.25 * (ratio - 1)) * 100) / 100);
  const info = { multiplier, demand, supply, at: new Date().toISOString() };
  await redis.set('surge:current', JSON.stringify(info), 'EX', 30);
  return info;
}

export async function riderStatus(riderId: string) {
  const r = (await q('SELECT id, capacity, load FROM riders WHERE id=$1', [riderId])).rows[0];
  if (!r) throw Errors.notFound('Rider');
  const loc = await getLocation(riderId);
  const active = (await q("SELECT id, status FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')", [riderId])).rows;
  return { id: r.id, capacity: r.capacity, load: r.load, online: !!loc?.online, location: loc, active_orders: active };
}

function round(n: number) { return Math.round(n * 1000) / 1000; }
