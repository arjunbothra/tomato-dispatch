import { redis, redisSub, keys } from './redis.js';
import { q, type Db } from './db.js';

type Listener = (event: { type: string; data: unknown }) => void;
const listeners = new Map<string, Set<Listener>>();

redisSub.on('message', (channel: string, message: string) => {
  const set = listeners.get(channel);
  if (!set) return;
  let parsed: { type: string; data: unknown };
  try { parsed = JSON.parse(message); } catch { return; }
  for (const l of set) {
    try { l(parsed); } catch { /* ignore */ }
  }
});

export async function subscribe(channel: string, l: Listener): Promise<() => Promise<void>> {
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
    await redisSub.subscribe(channel);
  }
  set.add(l);
  return async () => {
    const s = listeners.get(channel);
    if (!s) return;
    s.delete(l);
    if (s.size === 0) {
      listeners.delete(channel);
      await redisSub.unsubscribe(channel).catch(() => {});
    }
  };
}

export async function publishOrder(orderId: string, type: string, data: unknown) {
  await redis.publish(keys.orderChannel(orderId), JSON.stringify({ type, data }));
}
export async function publishRider(riderId: string, type: string, data: unknown) {
  await redis.publish(keys.riderChannel(riderId), JSON.stringify({ type, data }));
}

export async function recordEvent(
  db: Db, orderId: string, type: string, data: Record<string, unknown> = {}, actor?: { role: string; id?: string },
) {
  await q(
    'INSERT INTO order_events (order_id, type, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5)',
    [orderId, type, actor?.role ?? 'system', actor?.id ?? null, JSON.stringify(data)],
    db,
  );
}
