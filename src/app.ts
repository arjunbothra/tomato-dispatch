import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import cors from '@fastify/cors';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { AppError } from './errors.js';
import { redis } from './redis.js';
import { pool } from './db.js';
import { authRoutes } from './modules/auth/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { demoRoutes } from './modules/demo/routes.js';

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? (process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : { level: 'warn' }),
    trustProxy: true,
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomUUID(),
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', allErrors: false } },
  });

  // keep the raw body around, the webhook HMAC is computed over it
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (body === '' || body === undefined) return done(null, undefined);
    try { done(null, JSON.parse(body as string)); }
    catch { done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'), undefined); }
  });

  await app.register(cors, { origin: true });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Dispatch API',
        version: '1.0.0',
        description: 'Orders, payments, rider locations, queue-driven dispatch, live tracking (SSE) and AI support.\n\nErrors always look like `{"error": {"code", "message", "details?", "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: ['auth', 'orders', 'payments', 'riders', 'dispatch', 'tracking', 'support', 'admin', 'eval'].map((name) => ({ name })),
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  if (config.rateLimit.enabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.rateLimit.perMinute,
      timeWindow: '1 minute',
      redis,
      nameSpace: 'rl:',
      skipOnError: true,
      keyGenerator: (req) => {
        const h = req.headers.authorization;
        const token = h?.startsWith('Bearer ') ? h.slice(7) : (req.query as { token?: string } | undefined)?.token;
        const sub = token ? (jwt.decode(token) as jwt.JwtPayload | null)?.sub : undefined;
        return sub ? `u:${sub}` : `ip:${req.ip}`;
      },
      allowList: (req) => req.url.startsWith('/docs') || req.url === '/health' || req.url === '/demo' || req.url === '/app',
      errorResponseBuilder: (req, ctx) => ({
        statusCode: 429,
        error: { code: 'RATE_LIMITED', message: `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s`, request_id: req.id },
      }),
    });
  }

  app.setErrorHandler((err: FastifyError & { details?: unknown }, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({ error: { code, message, ...(details !== undefined ? { details } : {}), request_id: req.id } });

    if (err instanceof AppError) return send(err.statusCode, err.code, err.message, err.details);
    if ((err as any).statusCode === 429 && (err as any).error?.code === 'RATE_LIMITED') return reply.status(429).send(err);
    if (err.validation) {
      const ctx = err.validationContext;
      if (ctx === 'headers' && err.validation.some((v: any) => String(v.params?.missingProperty ?? '').includes('idempotency-key'))) {
        return send(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
      }
      return send(400, 'VALIDATION_ERROR', `${ctx ?? 'request'} ${err.validation[0]?.message ?? 'is invalid'}`.trim(),
        err.validation.map((v: any) => ({ path: `${ctx}${v.instancePath}`, message: v.message, params: v.params })));
    }
    const pgCode = (err as any).code as string | undefined;
    if (pgCode === '22P02') return send(400, 'VALIDATION_ERROR', 'Malformed identifier');
    if (pgCode === '23514') return send(409, 'CONSTRAINT_VIOLATION', 'Request conflicts with current state');
    if (pgCode === '23505') return send(409, 'CONFLICT', 'Request conflicts with current state');
    if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') return send(400, 'VALIDATION_ERROR', 'Body cannot be empty');
    if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return send(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json');
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return send(err.statusCode, err.code ?? 'BAD_REQUEST', err.message);
    req.log.error(err);
    return send(500, 'INTERNAL', 'Something went wrong');
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found`, request_id: req.id } }));

  app.get('/health', { schema: { hide: true } }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });
  app.get('/', { schema: { hide: true } }, async (req, reply) => {
    if (!req.headers.accept?.includes('text/html')) return { name: 'tomato-dispatch', docs: '/docs', health: '/health' };
    reply.type('text/html').send(`<!doctype html><meta charset="utf-8"><title>Tomato Dispatch</title>
<style>body{font:16px system-ui;max-width:560px;margin:60px auto;padding:0 20px;color:#222}a{color:#c0392b}li{margin:8px 0}</style>
<h1>Tomato Dispatch</h1>
<p>Food delivery backend: orders, payments, rider dispatch, live tracking and support.</p>
<ul>
<li><a href="/app">/app</a>: customer, restaurant and rider screens</li>
<li><a href="/demo">/demo</a>: live map of riders and orders</li>
<li><a href="/docs">/docs</a>: API reference</li>
<li><a href="/health">/health</a></li>
</ul>`);
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(adminRoutes);
  await app.register(evalRoutes);
  await app.register(demoRoutes);
  return app;
}
