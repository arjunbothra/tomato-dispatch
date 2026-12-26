// Load test: moving riders + orders through the full lifecycle.
// API_URL=http://localhost:3000 npm run simulate -- --riders 100 --orders 200
import { createHmac, randomUUID } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).reduce<string[][]>((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]]);
  return acc;
}, []));
const BASE = process.env.API_URL ?? args.url ?? 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const N_RIDERS = Number(args.riders ?? 100);
const N_ORDERS = Number(args.orders ?? 200);
const N_REST = Number(args.restaurants ?? 20);
const N_CUST = Number(args.customers ?? 80);
const SPEED_KMH = Number(args.speed ?? 150);
const ORDER_WINDOW_S = Number(args.window ?? 60);
const ACCEPT_RATE = Number(args.accept ?? 0.85);
const TIMEOUT_S = Number(args.timeout ?? 600);
const CENTER = { lat: 12.9716, lng: 77.5946 };

type P = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const km = (a: P, b: P) => {
  const R = 6371, t = (d: number) => (d * Math.PI) / 180;
  const s = Math.sin(t(b.lat - a.lat) / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(t(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};
const near = (c: P, r: number): P => {
  const d = r * Math.sqrt(Math.random()), th = Math.random() * 2 * Math.PI;
  return { lat: c.lat + (d / 111.32) * Math.cos(th), lng: c.lng + (d / (111.32 * Math.cos((c.lat * Math.PI) / 180))) * Math.sin(th) };
};

const stats = { pingErrors: 0, requests: 0, errors5xx: 0, accepts: 0, acceptConflicts: 0, lateAccepts: 0, ignored: 0, delivered: 0, pings: 0 };
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.requests++;
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status >= 500) stats.errors5xx++;
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function webhook(orderId: string, amount: number) {
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  stats.requests++;
  const res = await fetch(BASE + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${sig}` }, body: raw });
  return res.status;
}

interface Rider { id: string; token: string; capacity: number; pos: P; jobs: { orderId: string; pickup: P; dropoff: P; picked: boolean }[]; seen: Set<string> }

const assignment = new Map<string, string>(); // order -> rider
let doubleAssignments = 0;
let maxLoadSeen = 0;
const readyAt = new Map<string, number>();
const assignLatency: number[] = [];
const deliveredAt = new Map<string, number>();

async function main() {
  console.log(`[sim] ${BASE}: ${N_RIDERS} riders, ${N_ORDERS} orders, ${N_REST} restaurants over ${ORDER_WINDOW_S}s`);
  const actors = (await api('POST', '/api/eval/actors', undefined, {
    riders: N_RIDERS, restaurants: N_REST, customers: N_CUST, near: CENTER, rider_capacity: 2, restaurant_spread_km: 3,
  })).body;
  if (!actors?.riders) throw new Error('eval actors failed: ' + JSON.stringify(actors));
  const admin = (await api('POST', '/api/eval/admin')).body?.token;

  const riders: Rider[] = actors.riders.map((r: any) => ({ ...r, pos: near(CENTER, 4), jobs: [], seen: new Set() }));
  const restaurants = actors.restaurants as { id: string; token: string }[];
  const customers = actors.customers as { id: string; token: string }[];
  let stop = false;

  const step = 1;
  const riderLoops = riders.map((r, i) => riderLoop(r, i).catch((e) => console.error(`[sim] rider ${r.id} crashed:`, e?.message)));
  async function riderLoop(r: Rider, i: number) {
    await sleep((i / riders.length) * 5000);
    let lastPing = 0;
    let wander = near(CENTER, 4);
    while (!stop) {
      const job = r.jobs[0];
      const target = job ? (job.picked ? job.dropoff : job.pickup) : wander;
      const d = km(r.pos, target);
      const move = (SPEED_KMH / 3600) * step;
      if (d <= move) {
        r.pos = target;
        if (!job) wander = near(CENTER, 4);
        else if (!job.picked) {
          // batched orders share the restaurant
          for (const j of r.jobs.filter((j) => !j.picked && km(j.pickup, r.pos) < 0.05)) {
            const res = await api('POST', `/api/orders/${j.orderId}/status`, r.token, { status: 'PICKED_UP' });
            if (res.status === 200) j.picked = true;
          }
          r.jobs.sort((a, b) => Number(b.picked) - Number(a.picked));
        } else {
          const res = await api('POST', `/api/orders/${job.orderId}/status`, r.token, { status: 'DELIVERED' });
          if (res.status === 200) { stats.delivered++; deliveredAt.set(job.orderId, Date.now()); }
          r.jobs.shift();
        }
      } else {
        const f = move / d;
        r.pos = { lat: r.pos.lat + (target.lat - r.pos.lat) * f, lng: r.pos.lng + (target.lng - r.pos.lng) * f };
      }
      if (Date.now() - lastPing >= 5000) {
        lastPing = Date.now();
        stats.pings++;
        // --speed is fast-forward, don't report it as a real reading
        const pr = await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.pos.lat, lng: r.pos.lng, speed_kmh: Math.min(SPEED_KMH, 40) });
        if (pr.status !== 200) { stats.pingErrors++; if (stats.pingErrors <= 3) console.error('[sim] ping failed', pr.status, JSON.stringify(pr.body)); }
      }
      const offers = (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body?.offers ?? [];
      for (const f of offers) {
        if (r.seen.has(f.offer_id)) continue;
        r.seen.add(f.offer_id);
        if (Math.random() > ACCEPT_RATE) { stats.ignored++; continue; }
        const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
        if (res.status === 200) {
          stats.accepts++;
          const prev = assignment.get(f.order_id);
          if (prev && prev !== r.id) doubleAssignments++;
          assignment.set(f.order_id, r.id);
          const ra = readyAt.get(f.order_id);
          if (ra) assignLatency.push((Date.now() - ra) / 1000);
          r.jobs.push({ orderId: f.order_id, pickup: f.pickup, dropoff: f.dropoff, picked: false });
          maxLoadSeen = Math.max(maxLoadSeen, r.jobs.length);
          if (r.jobs.length > r.capacity) console.error(`[sim] rider ${r.id} carries ${r.jobs.length} > capacity`);
        } else if (res.status === 410) stats.lateAccepts++;
        else stats.acceptConflicts++;
      }
      await sleep(step * 1000);
    }
  }

  const t0 = Date.now();
  const orderIds: string[] = [];
  const orderFlows = Array.from({ length: N_ORDERS }, async (_, i) => {
    await sleep(Math.random() * ORDER_WINDOW_S * 1000);
    const c = customers[i % customers.length];
    const rest = restaurants[Math.floor(Math.random() * restaurants.length)];
    const key = randomUUID();
    const body = { restaurant_id: rest.id, items: [{ name: 'Thali', quantity: 1 + (i % 3), price: 180 }] };
    let o = await api('POST', '/api/orders', c.token, body, { 'idempotency-key': key });
    if (Math.random() < 0.1) o = await api('POST', '/api/orders', c.token, body, { 'idempotency-key': key });
    if (o.status >= 300) { console.error('[sim] create failed', o.status, o.body); return; }
    orderIds.push(o.body.id);
    await sleep(rnd(200, 1500));
    await webhook(o.body.id, o.body.total);
    await sleep(rnd(500, 2000));
    await api('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'ACCEPTED', prep_minutes: 10 });
    await sleep(rnd(2000, 6000));
    const r = await api('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'READY' });
    if (r.status === 200) readyAt.set(o.body.id, Date.now());
  });

  const progress = setInterval(() => {
    console.log(`[sim] t=${Math.round((Date.now() - t0) / 1000)}s placed=${orderIds.length} ready=${readyAt.size} assigned=${assignment.size} delivered=${stats.delivered} late_accepts=${stats.lateAccepts} ignored=${stats.ignored} ping_errors=${stats.pingErrors} 5xx=${stats.errors5xx}`);
  }, 10000);

  await Promise.all(orderFlows);
  const deadline = Date.now() + TIMEOUT_S * 1000;
  while (stats.delivered < orderIds.length && Date.now() < deadline) await sleep(1000);
  stop = true;
  await Promise.allSettled(riderLoops);
  clearInterval(progress);

  const inv = admin ? (await api('GET', '/api/admin/invariants', admin)).body : null;
  const pct = (xs: number[], p: number) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : 0);
  const summary = {
    duration_s: Math.round((Date.now() - t0) / 1000),
    orders_placed: orderIds.length,
    delivered: stats.delivered,
    assignments: assignment.size,
    client_seen_double_assignments: doubleAssignments,
    max_orders_held_by_one_rider: maxLoadSeen,
    ready_to_assigned_seconds: { p50: +pct(assignLatency, 0.5).toFixed(1), p95: +pct(assignLatency, 0.95).toFixed(1), max: +pct(assignLatency, 1).toFixed(1) },
    offers_ignored_to_force_timeouts: stats.ignored,
    late_accepts_rejected_410: stats.lateAccepts,
    accept_conflicts: stats.acceptConflicts,
    location_pings: stats.pings,
    location_ping_errors: stats.pingErrors,
    http_requests: stats.requests,
    http_5xx: stats.errors5xx,
    server_invariants: inv,
  };
  console.log(JSON.stringify(summary, null, 2));
  const ok = stats.pingErrors === 0 && stats.delivered === orderIds.length && doubleAssignments === 0 && maxLoadSeen <= 2 && stats.errors5xx === 0 && (!inv || inv.ok);
  console.log(ok ? '[sim] PASS: zero double assignment, capacity respected' : '[sim] FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
