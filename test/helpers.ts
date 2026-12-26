import { createHmac, randomUUID } from 'node:crypto';

export const API_BASE = process.env.API_URL ?? "http://localhost:3000";
export const BASE = process.env.API_URL ?? 'http://localhost:3000';
export const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
export const NEAR = { lat: 12.9352, lng: 77.6245 };

export async function api(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}

export interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function actors(n: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number; near?: { lat: number; lng: number } }): Promise<Actors> {
  const r = await api('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 0, customers: 0, near: NEAR, rider_capacity: 2, ...n } });
  if (r.status !== 201 && r.status !== 200) throw new Error(`actors failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function adminToken(): Promise<string> {
  return (await api('POST', '/api/eval/admin')).body.token;
}

export function signedWebhook(event: unknown, t = Math.floor(Date.now() / 1000), secret = SECRET) {
  const raw = JSON.stringify(event);
  const sig = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return { raw, header: `t=${t},v1=${sig}` };
}

export async function sendWebhook(event: unknown, opts: { t?: number; secret?: string; header?: string } = {}) {
  const { raw, header } = signedWebhook(event, opts.t, opts.secret);
  const res = await fetch(BASE + '/api/payments/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': opts.header ?? header }, body: raw,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function pay(order: { id: string; total: number }) {
  return sendWebhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
}

export async function placeOrder(customerToken: string, restaurantId: string, extra: Record<string, unknown> = {}, key = randomUUID()) {
  return api('POST', '/api/orders', { token: customerToken, headers: { 'idempotency-key': key }, body: { restaurant_id: restaurantId, items: [{ name: 'Biryani', quantity: 1, price: 250 }], ...extra } });
}

export async function setStatus(token: string, id: string, status: string, extra: Record<string, unknown> = {}) {
  return api('POST', `/api/orders/${id}/status`, { token, body: { status, ...extra } });
}

export async function readyOrder(a: Actors, ci = 0, ri = 0) {
  const o = (await placeOrder(a.customers[ci].token, a.restaurants[ri].id)).body;
  await pay(o);
  const acc = await setStatus(a.restaurants[ri].token, o.id, 'ACCEPTED');
  if (acc.status !== 200) throw new Error('accept failed ' + JSON.stringify(acc.body));
  const rdy = await setStatus(a.restaurants[ri].token, o.id, 'READY');
  if (rdy.status !== 200) throw new Error('ready failed ' + JSON.stringify(rdy.body));
  return o as { id: string; total: number };
}

export const offset = (p: { lat: number; lng: number }, km: number) => ({ lat: p.lat + km / 111.32, lng: p.lng });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15000, every = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(every);
  }
}

export async function offersOf(r: { id: string; token: string }) {
  return (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers as { offer_id: string; order_id: string }[];
}

// random area per test so riders from other tests don't pick up its orders
export function uniqueNear() {
  return { lat: 10 + Math.random() * 15, lng: 70 + Math.random() * 15 };
}
