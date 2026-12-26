import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { checkPassword, hashPassword, signToken, auth, me } from '../../auth.js';
import { AppError, Errors } from '../../errors.js';
import { q, tx } from '../../db.js';

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'], summary: 'Register a customer, restaurant or rider',
      body: Type.Object({
        role: Type.String({ enum: ['customer', 'restaurant', 'rider'] }),
        name: Type.String({ minLength: 1, maxLength: 100 }),
        email: Type.String({ format: 'email', maxLength: 200 }),
        password: Type.String({ minLength: 8, maxLength: 200 }),
        lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
        lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
        capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        prep_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 180 })),
      }),
    },
  }, async (req, reply) => {
    const b = req.body as any;
    if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) throw Errors.validation('Restaurants need lat and lng');
    const user = await tx(async (c) => {
      const u = (await c.query(
        'INSERT INTO users (role, name, email, password_hash) VALUES ($1,$2,lower($3),$4) ON CONFLICT (email) DO NOTHING RETURNING id, role',
        [b.role, b.name, b.email, hashPassword(b.password)])).rows[0];
      if (!u) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      if (b.role === 'customer') await c.query('INSERT INTO customers (id, lat, lng) VALUES ($1,$2,$3)', [u.id, b.lat ?? null, b.lng ?? null]);
      if (b.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [u.id, b.capacity ?? 2]);
      if (b.role === 'restaurant') await c.query('INSERT INTO restaurants (id, name, lat, lng, prep_minutes) VALUES ($1,$2,$3,$4,$5)', [u.id, b.name, b.lat, b.lng, b.prep_minutes ?? 15]);
      return u;
    });
    reply.code(201);
    return { id: user.id, role: user.role, token: signToken(user) };
  });

  app.post('/api/auth/login', {
    schema: {
      tags: ['auth'], summary: 'Exchange email + password for a JWT',
      body: Type.Object({ email: Type.String({ maxLength: 200 }), password: Type.String({ maxLength: 200 }) }),
    },
  }, async (req) => {
    const b = req.body as { email: string; password: string };
    const u = (await q('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [b.email])).rows[0];
    if (!u || !checkPassword(b.password, u.password_hash)) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    return { id: u.id, role: u.role, token: signToken(u) };
  });

  app.get('/api/auth/me', {
    preHandler: auth(),
    schema: { tags: ['auth'], summary: 'Who am I', security: [{ bearer: [] }] },
  }, async (req) => me(req));
}

export async function ensureAdmin(email: string, password: string) {
  if (!password) return;
  await q(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',lower($1),$2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [email, hashPassword(password)]);
}
