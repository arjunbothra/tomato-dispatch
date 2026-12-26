import { createHash } from 'node:crypto';
import type pg from 'pg';
import { q, tx } from '../../db.js';
import { redis, keys } from '../../redis.js';
import { config } from '../../config.js';
import { AppError, Errors } from '../../errors.js';
import type { AuthUser } from '../../auth.js';
import { publishOrder, recordEvent } from '../../events.js';
import { enqueueDispatch } from '../../queue.js';
import { travelSeconds, validLatLng } from '../../geo.js';
import { allowedNext, isLegal, rolesFor, type Status } from './stateMachine.js';
import { orderView, type OrderRow } from './view.js';

const DEFAULT_ITEM_PRICE = 150;
const BASE_DELIVERY_FEE = 30;

export interface CreateOrderBody {
  restaurant_id: string;
  items?: Array<{ name?: string; item_id?: string; quantity?: number; qty?: number; price?: number; unit_price?: number }>;
  dropoff?: { lat: number; lng: number };
  delivery_location?: { lat: number; lng: number };
  total?: number;
  notes?: string;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export async function currentSurge(): Promise<number> {
  const s = await redis.get('surge:current');
  const m = s ? Number(JSON.parse(s).multiplier) : 1;
  return Number.isFinite(m) && m >= 1 ? m : 1;
}

export async function createOrder(user: AuthUser, idemKey: string, body: CreateOrderBody) {
  const requestHash = createHash('sha256').update(canonical(body)).digest('hex');

  const restaurant = (await q('SELECT id, lat, lng, prep_minutes FROM restaurants WHERE id = $1', [body.restaurant_id])).rows[0];
  if (!restaurant) throw Errors.unprocessable('UNKNOWN_RESTAURANT', 'restaurant_id does not exist');

  let dropoff = body.dropoff ?? body.delivery_location;
  if (dropoff && !validLatLng(dropoff.lat, dropoff.lng)) throw Errors.validation('dropoff must have valid lat/lng');
  if (!dropoff) {
    const c = (await q('SELECT lat, lng FROM customers WHERE id = $1', [user.id])).rows[0];
    if (!c?.lat) throw Errors.validation('dropoff {lat,lng} is required (no saved address for this customer)');
    dropoff = { lat: c.lat, lng: c.lng };
  }

  const items = (body.items?.length ? body.items : [{ name: 'Meal', quantity: 1 }]).map((i) => ({
    name: i.name ?? i.item_id ?? 'Item',
    item_id: i.item_id ?? null,
    quantity: i.quantity ?? i.qty ?? 1,
    price: i.price ?? i.unit_price ?? DEFAULT_ITEM_PRICE,
  }));
  const surge = await currentSurge();
  let subtotal = round2(items.reduce((s, i) => s + i.price * i.quantity, 0));
  let fee = round2(BASE_DELIVERY_FEE * surge);
  let total = round2(subtotal + fee);
  if (typeof body.total === 'number') {
    // no menu service, so an explicit total is taken as the quote
    total = round2(body.total); fee = 0; subtotal = total;
  }
  const prep = restaurant.prep_minutes ?? config.eta.defaultPrepMinutes;
  const promiseSeconds = 120 + prep * 60 + 90 + 300
    + travelSeconds({ lat: restaurant.lat, lng: restaurant.lng }, dropoff) + config.eta.pickupHandlingSeconds;

  return tx(async (c) => {
    // a concurrent request with the same key blocks on the PK until this commits
    const ins = await c.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1,$2,$3)
       ON CONFLICT DO NOTHING RETURNING key`,
      [user.id, idemKey, requestHash],
    );
    if (!ins.rowCount) {
      const prev = (await c.query('SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id=$1 AND key=$2', [user.id, idemKey])).rows[0];
      if (prev.request_hash !== requestHash) {
        throw Errors.unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
      }
      const existing = (await c.query('SELECT * FROM orders WHERE id = $1', [prev.order_id])).rows[0];
      return { order: existing as OrderRow, replayed: true };
    }
    const o = (await c.query(
      `INSERT INTO orders (customer_id, restaurant_id, status, items, subtotal, delivery_fee, surge_multiplier, total,
                           pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, notes, prep_minutes, promised_at)
       VALUES ($1,$2,'PLACED',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now() + make_interval(secs => $14))
       RETURNING *`,
      [user.id, restaurant.id, JSON.stringify(items), subtotal, fee, surge, total,
        restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng, body.notes ?? null, prep, promiseSeconds],
    )).rows[0];
    await c.query('UPDATE idempotency_keys SET order_id=$1 WHERE customer_id=$2 AND key=$3', [o.id, user.id, idemKey]);
    await recordEvent(c, o.id, 'ORDER_PLACED', { total, surge_multiplier: surge }, user);
    return { order: o as OrderRow, replayed: false };
  });
}

export function canView(user: AuthUser, o: OrderRow, riderHasOffer = false): boolean {
  switch (user.role) {
    case 'admin': return true;
    case 'customer': return o.customer_id === user.id;
    case 'restaurant': return o.restaurant_id === user.id;
    case 'rider': return o.rider_id === user.id || riderHasOffer;
  }
}

export async function loadOrder(id: string): Promise<OrderRow> {
  const o = (await q('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
  if (!o) throw Errors.notFound('Order');
  return o;
}

export async function getOrderFor(user: AuthUser, id: string): Promise<OrderRow> {
  const o = await loadOrder(id);
  let hasOffer = false;
  if (user.role === 'rider' && o.rider_id !== user.id) {
    hasOffer = !!(await q("SELECT 1 FROM offers WHERE order_id=$1 AND rider_id=$2 AND status='PENDING'", [id, user.id])).rowCount;
  }
  // 404 rather than 403 so we don't confirm the order exists
  if (!canView(user, o, hasOffer)) throw Errors.notFound('Order');
  return o;
}

export async function releaseRider(c: pg.PoolClient, riderId: string) {
  await c.query('UPDATE riders SET load = load - 1 WHERE id = $1 AND load > 0', [riderId]);
}

export interface TransitionOpts { reason?: string; prep_minutes?: number }

export async function transition(user: AuthUser, orderId: string, to: Status, opts: TransitionOpts = {}) {
  const sideEffects: Array<() => Promise<unknown>> = [];
  const updated = await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0] as OrderRow | undefined;
    if (!o) throw Errors.notFound('Order');
    const from = o.status as Status;

    const party =
      user.role === 'admin' ||
      (user.role === 'customer' && o.customer_id === user.id) ||
      (user.role === 'restaurant' && o.restaurant_id === user.id) ||
      (user.role === 'rider' && o.rider_id === user.id);
    if (!party) {
      if (user.role === 'rider' && to === 'PICKED_UP' && from === 'READY') {
        throw Errors.forbidden('Only the rider assigned to this order can pick it up');
      }
      throw Errors.notFound('Order');
    }

    if (!isLegal(from, to)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move order from ${from} to ${to}`, { from, to, allowed: allowedNext(from) });
    }
    if (!rolesFor(from, to).includes(user.role)) {
      throw Errors.forbidden(`Role ${user.role} cannot move an order from ${from} to ${to}`);
    }

    const sets: string[] = ['status = $2', 'updated_at = now()'];
    const params: unknown[] = [orderId, to];
    const p = (v: unknown) => { params.push(v); return `$${params.length}`; };

    switch (to) {
      case 'ACCEPTED':
        if (o.payment_status !== 'PAID') {
          throw Errors.conflict('PAYMENT_NOT_CONFIRMED', 'Order cannot be accepted until payment succeeds', { payment_status: o.payment_status });
        }
        sets.push('accepted_at = now()');
        if (opts.prep_minutes) sets.push(`prep_minutes = ${p(opts.prep_minutes)}`);
        break;
      case 'READY':
        sets.push('ready_at = now()', "dispatch_status = 'SEARCHING'");
        sideEffects.push(() => enqueueDispatch(orderId, 'order_ready'));
        break;
      case 'PICKED_UP':
        if (!o.rider_id) throw Errors.conflict('NO_RIDER_ASSIGNED', 'Order has no rider yet');
        sets.push('picked_up_at = now()');
        break;
      case 'DELIVERED':
        sets.push('delivered_at = now()', "dispatch_status = 'DONE'");
        await releaseRider(c, o.rider_id!);
        sideEffects.push(() => detachFromRider(o.rider_id!, orderId));
        break;
      case 'CANCELLED': {
        sets.push('cancelled_at = now()', "dispatch_status = 'CANCELLED'", `cancel_reason = ${p(opts.reason ?? null)}`, `cancelled_by = ${p(user.role)}`);
        if (o.payment_status === 'PAID') sets.push("payment_status = 'REFUND_PENDING'");
        const pend = await c.query("UPDATE offers SET status='CANCELLED', responded_at=now() WHERE order_id=$1 AND status='PENDING' RETURNING rider_id", [orderId]);
        for (const r of pend.rows) await releaseRider(c, r.rider_id);
        if (o.rider_id && (from === 'READY' || from === 'PICKED_UP')) {
          await releaseRider(c, o.rider_id);
          sideEffects.push(() => detachFromRider(o.rider_id!, orderId));
        }
        break;
      }
    }
    const row = (await c.query(`UPDATE orders SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params)).rows[0] as OrderRow;
    await recordEvent(c, orderId, `STATUS_${to}`, { from, to, reason: opts.reason ?? null }, user);
    if (to === 'PICKED_UP' || to === 'DELIVERED' || to === 'CANCELLED') {
      sideEffects.push(() => redis.hset(keys.orderGeo(orderId), 'status', to));
    }
    return { row, from };
  });

  for (const fx of sideEffects) await fx().catch((e) => console.error('side effect failed', e));
  const view = await orderView(updated.row);
  await publishOrder(orderId, 'status', { order_id: orderId, status: to, previous: updated.from, at: view.updated_at, rider_id: view.rider_id, eta: view.eta });
  return view;
}

export async function detachFromRider(riderId: string, orderId: string) {
  await redis.multi().srem(keys.riderOrders(riderId), orderId).expire(keys.orderGeo(orderId), 3600).exec();
}

function round2(n: number) { return Math.round(n * 100) / 100; }
