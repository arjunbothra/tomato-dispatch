import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { config } from '../../config.js';
import { Errors } from '../../errors.js';
import { tx } from '../../db.js';
import { signToken } from '../../auth.js';
import { randomNear } from '../../geo.js';
import { writeLocation } from '../riders/locationStore.js';

export async function evalRoutes(app: FastifyInstance) {
  app.post('/api/eval/actors', {
    config: { rateLimit: false } as any,
    schema: {
      tags: ['eval'], summary: 'Create test actors with tokens (EVAL_ENABLED only)',
      description: 'Restaurants are placed at `near` (spread by restaurant_spread_km, default 0), customers get a saved address within 1-4 km. Riders start offline until their first location ping, unless seed_rider_locations=true.',
      body: Type.Object({
        riders: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000, default: 0 })),
        restaurants: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, default: 0 })),
        customers: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000, default: 0 })),
        near: Type.Optional(Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) })),
        rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        restaurant_spread_km: Type.Optional(Type.Number({ minimum: 0, maximum: 20 })),
        seed_rider_locations: Type.Optional(Type.Boolean()),
      }),
    },
  }, async (req, reply) => {
    if (!config.evalEnabled) throw Errors.notFound('Route');
    const b = req.body as {
      riders?: number; restaurants?: number; customers?: number; near?: { lat: number; lng: number };
      rider_capacity?: number; restaurant_spread_km?: number; seed_rider_locations?: boolean;
    };
    const near = b.near ?? { lat: 12.9716, lng: 77.5946 };
    const capacity = b.rider_capacity ?? config.riders.defaultCapacity;
    const nR = b.riders ?? 0, nS = b.restaurants ?? 0, nC = b.customers ?? 0;
    const tag = Date.now().toString(36);

    const out = await tx(async (c) => {
      const mk = async (role: string, n: number) => n === 0 ? [] : (await c.query(
        `INSERT INTO users (role, name) SELECT $1, $1 || '-' || $2 || '-' || g FROM generate_series(1,$3) g RETURNING id`,
        [role, tag, n])).rows.map((r) => r.id as string);
      const riderIds = await mk('rider', nR);
      const restIds = await mk('restaurant', nS);
      const custIds = await mk('customer', nC);
      if (riderIds.length) await c.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riderIds, capacity]);
      if (restIds.length) {
        const pts = restIds.map(() => (b.restaurant_spread_km ? randomNear(near, b.restaurant_spread_km) : near));
        await c.query(
          `INSERT INTO restaurants (id, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])`,
          [restIds, restIds.map((_, i) => `Restaurant ${tag}-${i + 1}`), pts.map((p) => p.lat), pts.map((p) => p.lng)]);
      }
      if (custIds.length) {
        const pts = custIds.map(() => {
          let p; do { p = randomNear(near, 4); } while (Math.hypot(p.lat - near.lat, p.lng - near.lng) * 111 < 1);
          return p;
        });
        await c.query('INSERT INTO customers (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
          [custIds, pts.map((p) => p.lat), pts.map((p) => p.lng)]);
      }
      return { riderIds, restIds, custIds };
    });

    if (b.seed_rider_locations) {
      await Promise.all(out.riderIds.map((id) => writeLocation(id, randomNear(near, 2.5))));
    }
    reply.code(200);
    return {
      riders: out.riderIds.map((id) => ({ id, token: signToken({ id, role: 'rider' }), capacity })),
      restaurants: out.restIds.map((id) => ({ id, token: signToken({ id, role: 'restaurant' }) })),
      customers: out.custIds.map((id) => ({ id, token: signToken({ id, role: 'customer' }) })),
    };
  });

  app.post('/api/eval/admin', {
    config: { rateLimit: false } as any,
    schema: { tags: ['eval'], summary: 'Create an admin and return its token (EVAL_ENABLED only)' },
  }, async (_req, reply) => {
    if (!config.evalEnabled) throw Errors.notFound('Route');
    const id = (await tx((c) => c.query("INSERT INTO users (role, name) VALUES ('admin','eval-admin') RETURNING id"))).rows[0].id;
    reply.code(200);
    return { id, token: signToken({ id, role: 'admin' }) };
  });
}
