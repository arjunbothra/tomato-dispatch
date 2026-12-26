import { describe, it, expect, beforeAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { api, actors, adminToken, placeOrder, pay, sendWebhook, setStatus, uniqueNear, type Actors } from './helpers.js';

let a: Actors;
let admin: string;
beforeAll(async () => {
  a = await actors({ riders: 1, restaurants: 2, customers: 2, near: uniqueNear() });
  admin = await adminToken();
});

describe('auth, validation and error format', () => {
  it('rejects missing and bad tokens with the standard error shape', async () => {
    const r = await api('GET', `/api/orders/${randomUUID()}`);
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(r.body.error.request_id).toBeTruthy();
    expect((await api('GET', `/api/orders/${randomUUID()}`, { token: 'nope' })).status).toBe(401);
  });

  it('enforces roles', async () => {
    const r = await placeOrder(a.riders[0].token, a.restaurants[0].id);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('validates input', async () => {
    const r = await api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: 'not-a-uuid' } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    const loc = await api('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: 200, lng: 0 } });
    expect(loc.status).toBe(400);
    const bad = await placeOrder(a.customers[0].token, randomUUID());
    expect(bad.status).toBe(422);
  });

  it('riders cannot act as other riders', async () => {
    const other = await actors({ riders: 1 });
    const r = await api('POST', `/api/riders/${other.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: 1, lng: 1 } });
    expect(r.status).toBe(403);
  });

  it('customers cannot see other customers\' orders', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[1].token })).status).toBe(404);
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[0].token })).status).toBe(200);
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.restaurants[1].token })).status).toBe(404);
  });

  it('serves OpenAPI docs', async () => {
    const r = await api('GET', '/docs/json');
    expect(r.status).toBe(200);
    expect(r.body.paths['/api/orders']).toBeTruthy();
  });
});

describe('contract details', () => {
  it('eval actors returns 200 with the documented shape', async () => {
    const r = await api('POST', '/api/eval/actors', { body: { riders: 1, restaurants: 1, customers: 1, near: uniqueNear(), rider_capacity: 2 } });
    expect(r.status).toBe(200);
    expect(r.body.riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 2 });
    expect(Object.keys(r.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(r.body.customers[0]).sort()).toEqual(['id', 'token']);
  });

  it('accepts lowercase status values', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    await pay(o);
    const r = await setStatus(a.restaurants[0].token, o.id, 'accepted');
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ACCEPTED');
  });

  it('accepts latitude/longitude in location pings', async () => {
    const r = await api('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { latitude: 12.9, longitude: 77.6 } });
    expect(r.status).toBe(200);
  });
});

describe('idempotent order creation', () => {
  it('requires the header', async () => {
    const r = await api('POST', '/api/orders', { token: a.customers[0].token, body: { restaurant_id: a.restaurants[0].id } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('returns the same order for a repeated key', async () => {
    const key = randomUUID();
    const r1 = await placeOrder(a.customers[0].token, a.restaurants[0].id, {}, key);
    const r2 = await placeOrder(a.customers[0].token, a.restaurants[0].id, {}, key);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(200);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r1.body).toMatchObject({ status: 'PLACED' });
    expect(typeof r1.body.total).toBe('number');
  });

  it('creates exactly one order under 20 concurrent requests with one key', async () => {
    const key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 20 }, () => placeOrder(a.customers[1].token, a.restaurants[0].id, {}, key)));
    const ids = new Set(rs.map((r) => r.body.id));
    expect(rs.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(ids.size).toBe(1);
  });

  it('rejects a reused key with a different body', async () => {
    const key = randomUUID();
    await placeOrder(a.customers[0].token, a.restaurants[0].id, {}, key);
    const r = await placeOrder(a.customers[0].token, a.restaurants[1].id, {}, key);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('state machine', () => {
  it('cannot accept before payment, can after', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const r = await setStatus(a.restaurants[0].token, o.id, 'ACCEPTED');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PAYMENT_NOT_CONFIRMED');
    expect((await pay(o)).status).toBe(200);
    expect((await setStatus(a.restaurants[0].token, o.id, 'ACCEPTED')).status).toBe(200);
  });

  it('rejects illegal transitions', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    for (const s of ['READY', 'PICKED_UP', 'DELIVERED', 'PLACED']) {
      const r = await setStatus(admin, o.id, s);
      expect(r.status, s).toBe(409);
      expect(r.body.error.code).toBe('ILLEGAL_TRANSITION');
      expect(r.body.error.details.allowed).toEqual(['ACCEPTED', 'CANCELLED']);
    }
    const bogus = await setStatus(admin, o.id, 'TELEPORTED');
    expect(bogus.status).toBe(400);
  });

  it('applies cancellation rules', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    await pay(o);
    await setStatus(a.restaurants[0].token, o.id, 'ACCEPTED');
    expect((await setStatus(a.customers[0].token, o.id, 'CANCELLED')).status).toBe(403);
    const c = await setStatus(a.restaurants[0].token, o.id, 'CANCELLED', { reason: 'out of stock' });
    expect(c.status).toBe(200);
    expect(c.body.payment_status).toBe('REFUND_PENDING');
    expect((await setStatus(admin, o.id, 'ACCEPTED')).status).toBe(409);

    const o2 = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    expect((await setStatus(a.customers[0].token, o2.id, 'CANCELLED')).status).toBe(200);
  });

  it('only the restaurant that owns the order can move it', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    await pay(o);
    expect((await setStatus(a.restaurants[1].token, o.id, 'ACCEPTED')).status).toBe(404);
  });
});

describe('payment webhook', () => {
  it('rejects forged signatures', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const ev = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
    expect((await sendWebhook(ev, { secret: 'whsec_wrong' })).status).toBe(401);
    expect((await sendWebhook(ev, { header: 'garbage' })).status).toBe(401);
    expect((await sendWebhook(ev, { header: '' })).status).toBe(401);
    // signature for a different body
    const res = await fetch(`${process.env.API_URL ?? 'http://localhost:3000'}/api/payments/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': (await import('./helpers.js')).signedWebhook(ev).header },
      body: JSON.stringify({ ...ev, data: { ...ev.data, amount: 1 } }),
    });
    expect(res.status).toBe(401);
    expect((await api('GET', `/api/orders/${o.id}`, { token: a.customers[0].token })).body.payment_status).toBe('PENDING');
  });

  it('rejects stale timestamps and replayed events', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const ev = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
    const old = await sendWebhook(ev, { t: Math.floor(Date.now() / 1000) - 3600 });
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('SIGNATURE_EXPIRED');
    const first = await sendWebhook(ev);
    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe('paid');
    const replay = await sendWebhook(ev);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('DUPLICATE_EVENT');
    const ev2 = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
    const many = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(ev2)));
    expect(many.filter((m) => m.status === 200)).toHaveLength(1);
  });

  it('rejects an amount that does not match the order', async () => {
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const r = await sendWebhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total + 50 } });
    expect(r.status).toBe(422);
  });
});
