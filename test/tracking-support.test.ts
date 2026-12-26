import { describe, it, expect } from 'vitest';
import { API_BASE, api, actors, offersOf, offset, readyOrder, placeOrder, setStatus, uniqueNear, waitFor, sleep } from './helpers.js';

const ping = (r: { id: string; token: string }, p: { lat: number; lng: number }) =>
  api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: p });

function track(orderId: string, token: string) {
  const events: { event: string; data: any }[] = [];
  const ctrl = new AbortController();
  const done = (async () => {
    const res = await fetch(`${API_BASE}/api/orders/${orderId}/track?token=${token}`, { signal: ctrl.signal });
    if (res.status !== 200) { events.push({ event: 'http_error', data: res.status }); return; }
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(chunk)?.[1];
        const data = /^data: (.*)$/m.exec(chunk)?.[1];
        if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
      }
    }
  })().catch(() => {});
  return { events, close: () => ctrl.abort(), done };
}

describe('live tracking (SSE)', () => {
  it('streams status, rider location and an updating ETA until delivery', async () => {
    const near = uniqueNear();
    const a = await actors({ riders: 1, restaurants: 1, customers: 1, near });
    const rider = a.riders[0];
    await ping(rider, offset(near, 1.0));
    const o = await readyOrder(a);
    const t = track(o.id, a.customers[0].token);
    await waitFor(async () => t.events.some((e) => e.event === 'snapshot'));

    const f = await waitFor(async () => (await offersOf(rider)).find((x) => x.order_id === o.id));
    await api('POST', `/api/riders/${rider.id}/offers/${f.offer_id}/accept`, { token: rider.token });
    await waitFor(async () => t.events.some((e) => e.event === 'rider_assigned'));

    await ping(rider, offset(near, 0.8));
    await sleep(1100);
    await ping(rider, offset(near, 0.4));
    const locs = await waitFor(async () => { const l = t.events.filter((e) => e.event === 'location'); return l.length >= 2 && l; });
    expect(locs[0].data).toMatchObject({ order_id: o.id, rider_id: rider.id });
    expect(locs[1].data.eta.seconds).toBeLessThan(locs[0].data.eta.seconds);
    expect(locs[1].data.eta.seconds).toBeGreaterThan(60);
    expect(locs[1].data.eta.seconds).toBeLessThan(3600);

    await setStatus(rider.token, o.id, 'PICKED_UP');
    await setStatus(rider.token, o.id, 'DELIVERED');
    await waitFor(async () => t.events.some((e) => e.event === 'end'));
    const statuses = t.events.filter((e) => e.event === 'status').map((e) => e.data.status);
    expect(statuses).toEqual(['PICKED_UP', 'DELIVERED']);
    t.close();
  });

  it('refuses to stream another customer\'s order', async () => {
    const a = await actors({ restaurants: 1, customers: 2 });
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const t = track(o.id, a.customers[1].token);
    await t.done;
    expect(t.events[0]).toEqual({ event: 'http_error', data: 404 });
  });
});

describe('AI support', () => {
  it('answers "where is my order" from real data', async () => {
    const a = await actors({ restaurants: 1, customers: 1, near: uniqueNear() });
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const r = await api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'Where is my order?', order_id: o.id } });
    expect(r.status).toBe(200);
    expect(r.body.facts.status).toBe('PLACED');
    expect(r.body.order_id).toBe(o.id);
    expect(r.body.tool_calls.some((c: any) => c.name === 'get_order_status')).toBe(true);
    expect(r.body.answer.toLowerCase()).not.toMatch(/\b(has been|was) delivered\b|on (its|the) way to you/);
  });

  it('explains lateness with a classified reason', async () => {
    const near = uniqueNear();
    const a = await actors({ restaurants: 1, customers: 1, near }); // no riders
    const o = await readyOrder(a);
    const r = await api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'Why is my order so late?', order_id: o.id } });
    expect(r.status).toBe(200);
    expect(r.body.intent).toBe('why_is_it_late');
    expect(r.body.facts.status).toBe('READY');
    expect(r.body.delay).toBeTruthy();
  });

  it('will not leak another customer\'s order', async () => {
    const a = await actors({ restaurants: 1, customers: 2 });
    const o = (await placeOrder(a.customers[0].token, a.restaurants[0].id)).body;
    const r = await api('POST', '/api/support/ask', { token: a.customers[1].token, body: { question: 'where is it?', order_id: o.id } });
    expect(r.status).toBe(200);
    expect(r.body.facts).toBeNull();
    expect(r.body.answer).not.toContain('PLACED');
  });
});
