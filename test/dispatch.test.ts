import { describe, it, expect } from 'vitest';
import {
  api, actors, adminToken, offersOf, offset, readyOrder, setStatus, sleep, uniqueNear, waitFor,
} from './helpers.js';

const ping = (r: { id: string; token: string }, p: { lat: number; lng: number }) =>
  api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: p });

describe('dispatch', () => {
  it('offers a READY order to the nearest online rider, never to an offline one', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 3, restaurants: 1, customers: 1, near });
    await ping(a.riders[0], offset(near, 2.0));
    await ping(a.riders[1], offset(near, 0.4));
    // riders[2] never pings
    const o = await readyOrder(a);
    const offer = await waitFor(async () => (await offersOf(a.riders[1])).find((f) => f.order_id === o.id));
    expect(offer.offer_id).toBeTruthy();
    expect(await offersOf(a.riders[0])).toHaveLength(0);

    const acc = await api('POST', `/api/riders/${a.riders[1].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token });
    expect(acc.status).toBe(200);
    expect(acc.body.order.rider_id).toBe(a.riders[1].id);
    expect((await api('POST', `/api/riders/${a.riders[1].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token })).status).toBe(200);
    expect((await api('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[0].token })).status).toBe(404);
    await sleep(500);
    expect(await offersOf(a.riders[0])).toHaveLength(0);

    expect((await setStatus(a.riders[0].token, o.id, 'PICKED_UP')).status).toBe(403);
    expect((await setStatus(a.riders[1].token, o.id, 'DELIVERED')).status).toBe(409);
    expect((await setStatus(a.riders[1].token, o.id, 'PICKED_UP')).status).toBe(200);
    const d = await setStatus(a.riders[1].token, o.id, 'DELIVERED');
    expect(d.status).toBe(200);
    const rider = await api('GET', `/api/riders/${a.riders[1].id}`, { token: a.riders[1].token });
    expect(rider.body.load).toBe(0);
  });

  it('declined offers move to the next rider immediately', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1, near });
    await ping(a.riders[0], offset(near, 0.2));
    await ping(a.riders[1], offset(near, 1.0));
    const o = await readyOrder(a);
    const f1 = await waitFor(async () => (await offersOf(a.riders[0])).find((f) => f.order_id === o.id));
    expect((await api('POST', `/api/riders/${a.riders[0].id}/offers/${f1.offer_id}/reject`, { token: a.riders[0].token })).status).toBe(200);
    const f2 = await waitFor(async () => (await offersOf(a.riders[1])).find((f) => f.order_id === o.id));
    expect(f2.offer_id).not.toBe(f1.offer_id);
  });

  it('respects rider capacity', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
    await ping(a.riders[0], near);
    const o1 = await readyOrder(a);
    const o2 = await readyOrder(a);
    const f = await waitFor(async () => (await offersOf(a.riders[0]))[0]);
    await sleep(1500);
    const all = await offersOf(a.riders[0]);
    expect(all).toHaveLength(1);
    expect([o1.id, o2.id]).toContain(f.order_id);
  });

  it('times out after the offer window, moves on, and rejects the late accept with 410', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 2, restaurants: 1, customers: 1, near });
    await ping(a.riders[0], offset(near, 0.1));
    await ping(a.riders[1], offset(near, 1.5));
    const o = await readyOrder(a);
    const first = await waitFor(async () => (await offersOf(a.riders[0])).find((f) => f.order_id === o.id));
    const keepAlive = setInterval(() => { void ping(a.riders[0], offset(near, 0.1)); void ping(a.riders[1], offset(near, 1.5)); }, 5000);
    try {
      const second = await waitFor(async () => (await offersOf(a.riders[1])).find((f) => f.order_id === o.id), 45000, 500);
      expect(second).toBeTruthy();
      const late = await api('POST', `/api/riders/${a.riders[0].id}/offers/${first.offer_id}/accept`, { token: a.riders[0].token });
      expect(late.status).toBe(410);
      expect(late.body.error.code).toBe('OFFER_EXPIRED');
      const ok = await api('POST', `/api/riders/${a.riders[1].id}/offers/${second.offer_id}/accept`, { token: a.riders[1].token });
      expect(ok.status).toBe(200);
    } finally { clearInterval(keepAlive); }
  });
});

describe('dispatch under concurrency', () => {
  it('60 riders, 150 orders, every rider grabbing every offer it sees: no double assignment, no overload', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 60, restaurants: 5, customers: 30, near, rider_capacity: 2 });
    const admin = await adminToken();
    await Promise.all(a.riders.map((r, i) => ping(r, offset(near, (i % 10) * 0.2))));

    const orders = await Promise.all(Array.from({ length: 150 }, (_, i) => readyOrder(a, i % 30, i % 5)));
    const ids = new Set(orders.map((o) => o.id));
    const delivered = new Set<string>();
    const accepted = new Map<string, string>(); // order -> rider

    const deadline = Date.now() + 75_000;
    while (delivered.size < orders.length && Date.now() < deadline) {
      await Promise.all(a.riders.map(async (r) => {
        const offers = (await offersOf(r)).filter((f) => ids.has(f.order_id));
        // accept every offer twice in parallel
        await Promise.all(offers.flatMap((f) => [1, 2].map(async () => {
          const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token });
          if (res.status === 200) {
            const prev = accepted.get(f.order_id);
            expect(prev === undefined || prev === r.id, `order ${f.order_id} accepted by ${prev} and ${r.id}`).toBe(true);
            accepted.set(f.order_id, r.id);
          }
        })));
        const mine = (await api('GET', '/api/orders?status=READY', { token: r.token })).body.orders as any[];
        for (const o of mine.filter((x) => ids.has(x.id))) {
          await setStatus(r.token, o.id, 'PICKED_UP');
          if ((await setStatus(r.token, o.id, 'DELIVERED')).status === 200) delivered.add(o.id);
        }
      }));
      const inv = (await api('GET', '/api/admin/invariants', { token: admin })).body;
      expect(inv.riders_over_capacity).toEqual([]);
      expect(inv.orders_with_multiple_accepted_offers).toEqual([]);
      await sleep(300);
    }
    expect(delivered.size).toBe(orders.length);
    const inv = (await api('GET', '/api/admin/invariants', { token: admin })).body;
    expect(inv.ok, JSON.stringify(inv)).toBe(true);
  });
});

describe('location store', () => {
  it('reports online riders and their last location', async () => {
    const a = await actors({ riders: 1 });
    expect((await api('GET', `/api/riders/${a.riders[0].id}`, { token: a.riders[0].token })).body.online).toBe(false);
    await ping(a.riders[0], { lat: 12.9, lng: 77.6 });
    const s = (await api('GET', `/api/riders/${a.riders[0].id}`, { token: a.riders[0].token })).body;
    expect(s.online).toBe(true);
    expect(s.location).toMatchObject({ lat: 12.9, lng: 77.6 });
  });

  it.runIf(process.env.SLOW === '1')('marks riders silent for 60s offline and stops offering to them', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, near });
    await ping(a.riders[0], near);
    await sleep(63_000);
    expect((await api('GET', `/api/riders/${a.riders[0].id}`, { token: a.riders[0].token })).body.online).toBe(false);
    await readyOrder(a);
    await sleep(2000);
    expect(await offersOf(a.riders[0])).toHaveLength(0);
  }, 90_000);
});
