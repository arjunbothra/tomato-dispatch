import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, me } from '../../auth.js';
import { q } from '../../db.js';
import { createOrder, getOrderFor, transition, type CreateOrderBody } from './service.js';
import { orderView } from './view.js';
import { STATUSES, type Status } from './stateMachine.js';

const LatLng = Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) });
const IdParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

export async function orderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    preHandler: auth('customer'),
    schema: {
      tags: ['orders'], summary: 'Place an order (idempotent)',
      description: 'Requires an Idempotency-Key header. Repeating a request with the same key returns the original order (200, Idempotent-Replayed: true); reusing a key with a different body is 422 IDEMPOTENCY_KEY_REUSED. Items without a price use a mock menu price; if dropoff is omitted the customer\'s saved location is used.',
      security: [{ bearer: [] }],
      headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 255 }) }),
      body: Type.Object({
        restaurant_id: Type.String({ format: 'uuid' }),
        items: Type.Optional(Type.Array(Type.Object({
          name: Type.Optional(Type.String({ maxLength: 200 })),
          item_id: Type.Optional(Type.String({ maxLength: 100 })),
          quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          qty: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          price: Type.Optional(Type.Number({ minimum: 0, maximum: 100000 })),
          unit_price: Type.Optional(Type.Number({ minimum: 0, maximum: 100000 })),
        }), { maxItems: 50 })),
        dropoff: Type.Optional(LatLng),
        delivery_location: Type.Optional(LatLng),
        total: Type.Optional(Type.Number({ minimum: 0, maximum: 1000000 })),
        notes: Type.Optional(Type.String({ maxLength: 500 })),
      }),
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'] as string;
    const { order, replayed } = await createOrder(me(req), key, req.body as CreateOrderBody);
    reply.header('Idempotent-Replayed', String(replayed));
    reply.code(replayed ? 200 : 201);
    return orderView(order);
  });

  app.get('/api/orders/:id', {
    preHandler: auth(),
    schema: { tags: ['orders'], summary: 'Get an order with live rider location and ETA', security: [{ bearer: [] }], params: IdParams },
  }, async (req) => {
    const { id } = req.params as { id: string };
    return orderView(await getOrderFor(me(req), id));
  });

  app.post('/api/orders/:id/status', {
    preHandler: auth(),
    preValidation: async (req) => {
      const b = req.body as { status?: unknown } | undefined;
      if (typeof b?.status === 'string') b.status = b.status.trim().toUpperCase();
    },
    schema: {
      tags: ['orders'], summary: 'Move an order through its state machine',
      description: [
        'PLACED -> ACCEPTED (restaurant; payment must have succeeded) -> READY (restaurant; triggers dispatch) -> PICKED_UP (assigned rider) -> DELIVERED (assigned rider).',
        'Cancellation: customer while PLACED; restaurant while PLACED/ACCEPTED; admin until DELIVERED.',
        'Illegal transitions return 409 ILLEGAL_TRANSITION with the allowed next states.',
      ].join('\n'),
      security: [{ bearer: [] }], params: IdParams,
      body: Type.Object({
        status: Type.String({ enum: [...STATUSES] }),
        reason: Type.Optional(Type.String({ maxLength: 300 })),
        prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 180 })),
      }),
    },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { status: Status; reason?: string; prep_minutes?: number };
    return transition(me(req), id, b.status, { reason: b.reason, prep_minutes: b.prep_minutes });
  });

  app.get('/api/orders', {
    preHandler: auth(),
    schema: {
      tags: ['orders'], summary: 'List my orders (customer, restaurant, rider) or all (admin)', security: [{ bearer: [] }],
      querystring: Type.Object({
        status: Type.Optional(Type.String({ enum: [...STATUSES] })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
      }),
    },
  }, async (req) => {
    const u = me(req);
    const { status, limit = 50 } = req.query as { status?: string; limit?: number };
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[u.role];
    const where: string[] = []; const params: unknown[] = [];
    if (col) { params.push(u.id); where.push(`${col} = $${params.length}`); }
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    params.push(limit);
    const rows = (await q(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`, params)).rows;
    return { orders: await Promise.all(rows.map((r) => orderView(r))) };
  });

  app.get('/api/orders/:id/events', {
    preHandler: auth(),
    schema: { tags: ['orders'], summary: 'Order timeline (audit log)', security: [{ bearer: [] }], params: IdParams },
  }, async (req) => {
    const { id } = req.params as { id: string };
    await getOrderFor(me(req), id);
    const rows = (await q('SELECT type, actor_role, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [id])).rows;
    return { events: rows };
  });
}
