import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, me } from '../../auth.js';
import { keys } from '../../redis.js';
import { subscribe } from '../../events.js';
import { getOrderFor, loadOrder } from '../orders/service.js';
import { orderView } from '../orders/view.js';

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

export async function trackingRoutes(app: FastifyInstance) {
  app.get('/api/orders/:id/track', {
    preHandler: auth(),
    schema: {
      tags: ['tracking'], summary: 'Live tracking stream (Server-Sent Events)',
      description: [
        'Auth: Authorization: Bearer <token>, or ?token=<jwt> for browser EventSource.',
        'Events: `snapshot` (full order on connect), `status` (state change + ETA), `rider_assigned`, `location` (rider lat/lng + fresh ETA, every ping ~5s), `dispatch` (searching / offered), `eta` (recomputed every 15s), `end` (stream closes after DELIVERED/CANCELLED).',
        'Every event data is JSON. A `: keep-alive` comment is sent every 15s.',
      ].join('\n'),
      security: [{ bearer: [] }],
      params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
      querystring: Type.Object({ token: Type.Optional(Type.String()) }),
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const user = me(req);
    const order = await getOrderFor(user, id);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    let closed = false;
    let seq = 0;
    const send = (event: string, data: unknown) => {
      if (closed) return;
      res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    res.write('retry: 3000\n\n');

    const finish = async () => {
      if (closed) return;
      send('end', { order_id: id });
      cleanup();
      res.end();
    };

    const unsubscribe = await subscribe(keys.orderChannel(id), (ev) => {
      send(ev.type, ev.data);
      const st = (ev.data as any)?.status;
      if (ev.type === 'status' && TERMINAL.has(st)) void finish();
    });
    const heartbeat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n'); }, 15000);
    const etaTimer = setInterval(async () => {
      try {
        const v = await orderView(await loadOrder(id));
        send('eta', { order_id: id, status: v.status, eta: v.eta, rider: v.rider });
      } catch { /* ignore */ }
    }, 15000);

    function cleanup() {
      closed = true;
      clearInterval(heartbeat);
      clearInterval(etaTimer);
      void unsubscribe();
    }
    req.raw.on('close', cleanup);

    send('snapshot', await orderView(order));
    if (TERMINAL.has(order.status)) await finish();
  });
}
