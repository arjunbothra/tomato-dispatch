import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import { q } from '../../db.js';
import type { AuthUser } from '../../auth.js';
import { AppError } from '../../errors.js';
import { getOrderFor } from '../orders/service.js';
import { orderView } from '../orders/view.js';
import { analyzeDelay, type DelayAnalysis } from './delays.js';

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'placed and waiting for the restaurant to accept it',
  ACCEPTED: 'accepted and being prepared by the restaurant',
  READY: 'ready at the restaurant',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const tools: Anthropic.Beta.BetaTool[] = [
  {
    name: 'get_order_status',
    description: 'Current status, payment state, rider assignment, items, totals and timestamps for one order. Call this before saying anything about an order.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string', description: 'Order UUID' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'get_live_tracking',
    description: 'Live rider position (with how fresh it is) and the current ETA with its breakdown by leg.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'get_delay_analysis',
    description: 'Whether the order is late versus the promised time, by how many minutes, and the classified reasons with evidence. Use for any "why is it late / taking long" question.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'get_order_timeline',
    description: 'Chronological event log for the order (payment, acceptance, offers to riders, pickup...).',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'list_my_recent_orders',
    description: 'The caller\'s most recent orders (id, status, created time). Use when no order id was given.',
    input_schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 10 } }, additionalProperties: false },
  },
];

const SYSTEM = `You are the customer support assistant for Tomato, a food delivery app.
You answer questions like "where is my order?" and "why is it late?".

Rules:
- Only state facts that a tool returned in this conversation. Never guess or invent an order status, location, ETA, rider detail or reason.
- Always call get_order_status before describing an order. For location or arrival time call get_live_tracking; for lateness call get_delay_analysis.
- If a tool returns an error or no data, say you could not find that information. Do not fill the gap.
- Describe the status in plain words (e.g. "being prepared", "on the way"). Give ETAs as minutes from now.
- Reasons for a delay must come from get_delay_analysis. If it lists none, say the order is on track or that you see no specific cause.
- Be brief: 2-4 sentences, friendly, no markdown headers. Do not mention tools, JSON or internal codes.`;

interface Ctx { user: AuthUser; touched: Map<string, any> }

async function runTool(name: string, input: any, ctx: Ctx): Promise<unknown> {
  const load = async (id: string) => {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(400, 'BAD_ID', 'order_id must be a UUID');
    const o = await getOrderFor(ctx.user, id);
    ctx.touched.set(o.id, o);
    return o;
  };
  switch (name) {
    case 'get_order_status': {
      const v = await orderView(await load(input.order_id));
      return {
        order_id: v.id, status: v.status, status_meaning: STATUS_TEXT[v.status], payment_status: v.payment_status,
        rider_assigned: !!v.rider_id, dispatch_status: v.dispatch_status, items: v.items, total: v.total, currency: v.currency,
        created_at: v.created_at, promised_at: v.promised_at, timestamps: v.timestamps, cancel_reason: v.cancel_reason,
      };
    }
    case 'get_live_tracking': {
      const v = await orderView(await load(input.order_id));
      return {
        order_id: v.id, status: v.status,
        rider: v.rider ? { ...v.rider, seconds_since_last_ping: Math.round((Date.now() - Date.parse(v.rider.last_seen_at)) / 1000) } : null,
        eta: v.eta ? { minutes_from_now: Math.round(v.eta.seconds / 60), expected_at: v.eta.at, stage: v.eta.stage, confidence: v.eta.confidence } : null,
      };
    }
    case 'get_delay_analysis':
      return analyzeDelay(await load(input.order_id));
    case 'get_order_timeline': {
      const o = await load(input.order_id);
      const ev = (await q('SELECT type, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id])).rows;
      return { order_id: o.id, events: ev.map((e) => ({ type: e.type, at: e.created_at, ...(e.type.startsWith('OFFER') ? {} : { data: e.data }) })) };
    }
    case 'list_my_recent_orders': {
      const lim = Math.min(10, Number(input.limit) || 5);
      const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[ctx.user.role];
      const rows = col
        ? (await q(`SELECT id, status, created_at, total FROM orders WHERE ${col}=$1 ORDER BY created_at DESC LIMIT $2`, [ctx.user.id, lim])).rows
        : (await q('SELECT id, status, created_at, total FROM orders ORDER BY created_at DESC LIMIT $1', [lim])).rows;
      return { orders: rows };
    }
    default:
      throw new AppError(400, 'UNKNOWN_TOOL', `Unknown tool ${name}`);
  }
}

export type Intent = 'where_is_my_order' | 'why_is_it_late' | 'general';
export function detectIntent(question: string): Intent {
  const s = question.toLowerCase();
  if (/\b(late|delay|delayed|slow|long|taking so|still not|why)\b/.test(s)) return 'why_is_it_late';
  if (/\b(where|status|track|eta|when|arriv|coming|rider)\b/.test(s)) return 'where_is_my_order';
  return 'general';
}

// returns the offending phrase if the answer claims a status the order isn't in
export function contradictsStatus(text: string, status: string): string | null {
  const s = text.toLowerCase();
  const claims: [RegExp, string[]][] = [
    [/\b(has been|was|been|is|got|already) delivered\b|\bdelivered (to you|successfully)\b/, ['DELIVERED']],
    [/\b(has been|was|is) cancell?ed\b/, ['CANCELLED']],
    [/\b(has been|was|been|already) picked up\b|\b(is )?on (its|the) way to you\b|\bout for delivery\b/, ['PICKED_UP', 'DELIVERED']],
  ];
  for (const [re, ok] of claims) {
    const m = s.match(re);
    if (m && !ok.includes(status)) {
      const before = s.slice(Math.max(0, (m.index ?? 0) - 12), m.index);
      if (/\b(not|n't|yet to|hasn't|isn't|soon be|will be)\b/.test(before)) continue;
      return m[0];
    }
  }
  return null;
}

function templatedAnswer(intent: Intent, status: any, track: any, delay: DelayAnalysis | null): string {
  if (!status) return "I couldn't find that order on your account. Please check the order id.";
  const parts: string[] = [`Your order is ${STATUS_TEXT[status.status]}.`];
  if (status.status === 'DELIVERED') parts.push(`It was delivered at ${new Date(status.timestamps.delivered_at).toLocaleTimeString('en-IN')}.`);
  if (track?.eta) parts.push(`Expected in about ${track.eta.minutes_from_now} minute${track.eta.minutes_from_now === 1 ? '' : 's'}.`);
  if (track?.rider && status.status === 'READY') parts.push('Your rider is heading to the restaurant.');
  if (status.status === 'READY' && !status.rider_assigned) parts.push("We're assigning a rider now.");
  if (intent === 'why_is_it_late' && delay) {
    if (delay.primary_reason) {
      const r = delay.reasons.find((x) => x.code === delay.primary_reason)!;
      parts.push(`${delay.is_delayed ? `It's running about ${delay.minutes_late} min behind the promised time. ` : ''}Reason: ${r.description.toLowerCase()}.`);
    } else if (!delay.is_delayed && !['DELIVERED', 'CANCELLED'].includes(status.status)) {
      parts.push('It is on track for the time we promised.');
    }
  }
  return parts.join(' ');
}

export interface SupportAnswer {
  answer: string;
  intent: Intent;
  order_id: string | null;
  source: 'llm' | 'rules';
  facts: { status: string; payment_status: string; rider_assigned: boolean; eta_minutes: number | null } | null;
  delay: DelayAnalysis | null;
  tool_calls: { name: string; input: unknown; ok: boolean }[];
  guard?: string;
}

let client: Anthropic | null = null;
function llm(): Anthropic | null {
  if (!config.ai.enabled) return null;
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return null;
  client ??= new Anthropic({ timeout: 45_000, maxRetries: 1 });
  return client;
}

export async function answer(user: AuthUser, question: string, orderId?: string): Promise<SupportAnswer> {
  const ctx: Ctx = { user, touched: new Map() };
  const intent = detectIntent(question);
  const calls: SupportAnswer['tool_calls'] = [];
  const call = async (name: string, input: any) => {
    try { const r = await runTool(name, input, ctx); calls.push({ name, input, ok: true }); return r; }
    catch (e: any) { calls.push({ name, input, ok: false }); return { error: e?.code === 'NOT_FOUND' ? 'Order not found for this account' : (e?.message ?? 'tool failed') }; }
  };

  let targetId = orderId ?? null;
  if (!targetId) {
    const recent = (await call('list_my_recent_orders', { limit: 5 })) as any;
    targetId = recent?.orders?.find((o: any) => !['DELIVERED', 'CANCELLED'].includes(o.status))?.id ?? recent?.orders?.[0]?.id ?? null;
  }

  let text: string | null = null;
  let source: SupportAnswer['source'] = 'rules';
  const c = llm();
  if (c) {
    try {
      text = await runLlm(c, question, targetId, ctx, calls);
      source = 'llm';
    } catch (e: any) {
      console.error('[support] LLM failed, using rules:', e?.message);
    }
  }

  // read the real state ourselves to check the model's answer against
  const status = targetId ? ((await call('get_order_status', { order_id: targetId })) as any) : null;
  const okStatus = status && !status.error ? status : null;
  const track = okStatus ? ((await call('get_live_tracking', { order_id: targetId })) as any) : null;
  const delay = okStatus ? ((await call('get_delay_analysis', { order_id: targetId })) as DelayAnalysis) : null;

  let guard: string | undefined;
  if (text && okStatus) {
    const bad = contradictsStatus(text, okStatus.status);
    if (bad) { guard = `model claimed "${bad}" but status is ${okStatus.status}; replaced with grounded answer`; text = null; source = 'rules'; }
  }
  if (text && !okStatus && targetId) { guard = 'order not accessible; replaced model answer'; text = null; source = 'rules'; }
  if (!text) text = targetId ? templatedAnswer(intent, okStatus, track, delay) : "I couldn't find any orders on your account.";

  return {
    answer: text,
    intent,
    order_id: okStatus ? targetId : null,
    source,
    facts: okStatus ? {
      status: okStatus.status, payment_status: okStatus.payment_status, rider_assigned: okStatus.rider_assigned,
      eta_minutes: track?.eta?.minutes_from_now ?? null,
    } : null,
    delay: okStatus ? delay : null,
    tool_calls: calls,
    ...(guard ? { guard } : {}),
  };
}

async function runLlm(c: Anthropic, question: string, orderId: string | null, ctx: Ctx, calls: SupportAnswer['tool_calls']) {
  const userText = orderId
    ? `Order id: ${orderId}\nCustomer question: ${question}`
    : `The customer has no orders on file.\nCustomer question: ${question}`;
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: userText }];

  for (let turn = 0; turn < 6; turn++) {
    const res = await c.beta.messages.create({
      model: config.ai.model,
      max_tokens: 4000,
      system: SYSTEM,
      tools,
      messages,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (res.stop_reason === 'refusal') throw new Error('model refused');
    if (res.stop_reason !== 'tool_use') {
      const out = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (!out) throw new Error('empty answer');
      return out;
    }
    messages.push({ role: 'assistant', content: res.content });
    const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(uses.map(async (u) => {
      try {
        const r = await runTool(u.name, u.input, ctx);
        calls.push({ name: u.name, input: u.input, ok: true });
        return { type: 'tool_result' as const, tool_use_id: u.id, content: JSON.stringify(r) };
      } catch (e: any) {
        calls.push({ name: u.name, input: u.input, ok: false });
        return { type: 'tool_result' as const, tool_use_id: u.id, is_error: true, content: e?.code === 'NOT_FOUND' ? 'Order not found for this account' : String(e?.message ?? 'error') };
      }
    }));
    messages.push({ role: 'user', content: results });
  }
  throw new Error('tool loop did not finish');
}
