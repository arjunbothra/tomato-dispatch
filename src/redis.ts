import { Redis } from 'ioredis';
import { config } from './config.js';

function make(name: string, opts: Record<string, unknown> = {}) {
  const r = new Redis(config.redisUrl, { connectionName: name, ...opts });
  r.on('error', (e) => console.error(`[redis:${name}]`, e.message));
  return r;
}

export const redis = make('cmd');
export const redisSub = make('sub');
// bullmq needs maxRetriesPerRequest: null
export const bullConnection = () => make('bull', { maxRetriesPerRequest: null });

export const keys = {
  geo: 'riders:geo',
  lastSeen: 'riders:last_seen',
  riderLoc: (id: string) => `rider:${id}:loc`,
  riderOrders: (id: string) => `rider:${id}:orders`,
  orderGeo: (id: string) => `order:${id}:geo`,
  orderChannel: (id: string) => `ch:order:${id}`,
  riderChannel: (id: string) => `ch:rider:${id}`,
};
