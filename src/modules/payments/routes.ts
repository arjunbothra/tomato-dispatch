import type { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config.js';
import { AppError, Errors } from '../../errors.js';
import { tx } from '../../db.js';
import { publishOrder, recordEvent } from '../../events.js';

export function parseSignatureHeader(h: string | undefined) {
  if (!h) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of h.split(',')) {
    const [k, ...rest] = part.trim().split('=');
    const v = rest.join('=');
    if (k === 't') t = /^\d+$/.test(v) ? Number(v) : NaN;
    else if (k === 'v1') v1.push(v);
  }
  return t === null || !v1.length ? null : { t, v1 };
}

export function sign(secret: string, t: number, rawBody: string) {
  return createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
}

export function verifySignature(header: string | undefined, rawBody: string, now = Math.floor(Date.now() / 1000)) {
  const parsed = parseSignatureHeader(header);
  if (!parsed || !Number.isFinite(parsed.t)) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  if (Math.abs(now - parsed.t) > config.webhookToleranceSeconds) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', `Signature timestamp is outside the ${config.webhookToleranceSeconds}s tolerance window`);
  }
  const expected = Buffer.from(sign(config.webhookSecret, parsed.t, rawBody), 'hex');
  const match = parsed.v1.some((sig) => {
    if (!/^[0-9a-fA-F]+$/.test(sig)) return false;
    const got = Buffer.from(sig, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match payload');
  return parsed.t;
}

function amountMatches(amount: number, total: number) {
  // allow both 499.00 and 49900 (paise)
  return Math.abs(amount - total) < 0.005 || Math.abs(amount - Math.round(total * 100)) < 0.5;
}

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    config: { rateLimit: false } as any,
    schema: {
      tags: ['payments'], summary: 'Mock payment provider webhook (signed)',
      description: [
        'Header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.',
        '401 INVALID_SIGNATURE (forged), 401 SIGNATURE_EXPIRED (timestamp older than 5 min), 409 DUPLICATE_EVENT (same event id replayed; not processed again).',
        'payment.succeeded marks the order PAID, which is required before the restaurant can ACCEPT it.',
      ].join('\n'),
      headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
    },
  }, async (req, reply) => {
    const raw = (req as any).rawBody as string | undefined;
    if (raw === undefined) throw Errors.validation('Body must be JSON');
    const signedAt = verifySignature(req.headers['x-signature'] as string | undefined, raw);

    const ev = req.body as any;
    if (!ev || typeof ev.id !== 'string' || !ev.id || typeof ev.type !== 'string') {
      throw Errors.validation('Event must have string id and type');
    }
    const orderId: string | undefined = ev.data?.order_id;
    const amount: number | undefined = typeof ev.data?.amount === 'number' ? ev.data.amount : undefined;
    if (ev.type.startsWith('payment.') && (typeof orderId !== 'string' || !/^[0-9a-f-]{36}$/i.test(orderId))) {
      throw Errors.validation('data.order_id must be an order id');
    }

    const result = await tx(async (c) => {
      const ins = await c.query(
        'INSERT INTO payment_events (event_id, type, order_id, amount, signed_at, outcome) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING RETURNING event_id',
        [ev.id, ev.type, orderId ?? null, amount ?? null, signedAt, 'processing'],
      );
      if (!ins.rowCount) return { duplicate: true as const };

      let outcome = 'ignored';
      if (ev.type === 'payment.succeeded' || ev.type === 'payment.failed') {
        const o = (await c.query('SELECT id, status, payment_status, total FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
        if (!o) throw Errors.notFound('Order');
        if (ev.type === 'payment.succeeded') {
          if (amount !== undefined && !amountMatches(amount, Number(o.total))) {
            throw Errors.unprocessable('AMOUNT_MISMATCH', `Paid amount ${amount} does not match order total ${o.total}`);
          }
          if (o.payment_status === 'PAID') outcome = 'already_paid';
          else if (o.status === 'CANCELLED') {
            outcome = 'order_cancelled_refund_pending';
            await c.query("UPDATE orders SET payment_status='REFUND_PENDING', updated_at=now() WHERE id=$1", [o.id]);
          } else {
            outcome = 'paid';
            await c.query("UPDATE orders SET payment_status='PAID', paid_at=now(), updated_at=now() WHERE id=$1", [o.id]);
            await recordEvent(c, o.id, 'PAYMENT_SUCCEEDED', { event_id: ev.id, amount: amount ?? null }, { role: 'system' });
          }
        } else {
          if (o.payment_status === 'PENDING') {
            outcome = 'payment_failed';
            await c.query("UPDATE orders SET payment_status='FAILED', updated_at=now() WHERE id=$1", [o.id]);
            await recordEvent(c, o.id, 'PAYMENT_FAILED', { event_id: ev.id }, { role: 'system' });
          } else outcome = 'ignored_not_pending';
        }
      }
      await c.query('UPDATE payment_events SET outcome=$2 WHERE event_id=$1', [ev.id, outcome]);
      return { duplicate: false as const, outcome };
    });

    if (result.duplicate) {
      throw Errors.conflict('DUPLICATE_EVENT', `Event ${ev.id} was already processed`);
    }
    if (result.outcome === 'paid') await publishOrder(orderId!, 'payment', { order_id: orderId, payment_status: 'PAID' });
    reply.code(200);
    return { received: true, event_id: ev.id, outcome: result.outcome };
  });
}
