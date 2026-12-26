import { q } from '../../db.js';
import { isOnline } from '../riders/locationStore.js';
import { orderView, type OrderRow } from '../orders/view.js';

export const DELAY_REASONS = {
  PAYMENT_PENDING: 'Payment has not been confirmed yet',
  RESTAURANT_SLOW_TO_ACCEPT: 'Restaurant has not accepted the paid order',
  KITCHEN_PREP_OVERRUN: 'Food is taking longer than the stated prep time',
  NO_RIDER_AVAILABLE: 'No free rider nearby yet',
  RIDER_OFFERS_DECLINED: 'Nearby riders declined or let the offer time out',
  RIDER_SLOW_TO_PICKUP: 'Assigned rider is taking longer than expected to reach the restaurant',
  RIDER_OFFLINE: 'Assigned rider has stopped sending location',
  SLOW_IN_TRANSIT: 'Delivery leg is taking longer than expected',
  HIGH_DEMAND: 'Ordered during high demand (surge pricing was active)',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayAnalysis {
  order_id: string;
  status: string;
  is_delayed: boolean;
  minutes_late: number;
  promised_at: string | null;
  projected_delivery_at: string | null;
  primary_reason: DelayReason | null;
  reasons: { code: DelayReason; description: string; evidence: Record<string, unknown> }[];
  stage: string;
}

const min = (ms: number) => Math.round(ms / 60000);

// Rules run in pipeline order, so the earliest-stage cause becomes the primary reason.
export async function analyzeDelay(o: OrderRow, now = Date.now()): Promise<DelayAnalysis> {
  const view = await orderView(o);
  const t = (d: unknown) => (d ? new Date(d as string).getTime() : null);
  const reasons: DelayAnalysis['reasons'] = [];
  const add = (code: DelayReason, evidence: Record<string, unknown>) => reasons.push({ code, description: DELAY_REASONS[code], evidence });

  const created = t(o.created_at)!;
  const paid = t(o.paid_at), accepted = t(o.accepted_at), ready = t(o.ready_at);
  const assigned = t(o.assigned_at), picked = t(o.picked_up_at);
  const prepMs = (o.prep_minutes ?? 15) * 60000;

  if (o.status === 'PLACED' && o.payment_status !== 'PAID' && now - created > 5 * 60000) {
    add('PAYMENT_PENDING', { minutes_since_order: min(now - created), payment_status: o.payment_status });
  }
  if (o.status === 'PLACED' && paid && now - paid > 5 * 60000) {
    add('RESTAURANT_SLOW_TO_ACCEPT', { minutes_since_payment: min(now - paid) });
  }
  if (accepted && (o.status === 'ACCEPTED' ? now : ready ?? now) - accepted > prepMs + 5 * 60000) {
    add('KITCHEN_PREP_OVERRUN', { prep_minutes: o.prep_minutes, minutes_in_kitchen: min((ready ?? now) - accepted) });
  }
  if (o.status === 'READY' || assigned) {
    const offers = (await q<{ status: string; n: number }>(
      'SELECT status, count(*)::int AS n FROM offers WHERE order_id=$1 GROUP BY status', [o.id])).rows;
    const c = Object.fromEntries(offers.map((r) => [r.status, r.n])) as Record<string, number>;
    const declined = (c.EXPIRED ?? 0) + (c.REJECTED ?? 0);
    const waitEnd = assigned ?? now;
    if (ready && waitEnd - ready > 3 * 60000) {
      if (declined >= 2) add('RIDER_OFFERS_DECLINED', { offers_expired: c.EXPIRED ?? 0, offers_rejected: c.REJECTED ?? 0, minutes_waiting_for_rider: min(waitEnd - ready) });
      else add('NO_RIDER_AVAILABLE', { minutes_waiting_for_rider: min(waitEnd - ready), offers_made: Object.values(c).reduce((a, b) => a + b, 0) });
    }
  }
  if (o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    if (!(await isOnline(o.rider_id))) add('RIDER_OFFLINE', { rider_id: o.rider_id, last_seen_at: view.rider?.last_seen_at ?? null });
  }
  if (o.status === 'READY' && assigned && now - assigned > 15 * 60000) {
    add('RIDER_SLOW_TO_PICKUP', { minutes_since_assignment: min(now - assigned) });
  }
  if (o.status === 'PICKED_UP' && picked && view.eta && now - picked > 25 * 60000) {
    add('SLOW_IN_TRANSIT', { minutes_since_pickup: min(now - picked) });
  }
  if (Number(o.surge_multiplier) > 1.2) add('HIGH_DEMAND', { surge_multiplier: Number(o.surge_multiplier) });

  const promised = t(o.promised_at);
  const projected = o.status === 'DELIVERED' ? t(o.delivered_at) : view.eta ? now + view.eta.seconds * 1000 : null;
  const late = promised && projected ? Math.max(0, min(projected - promised)) : 0;
  const isDelayed = o.status !== 'CANCELLED' && late >= 1;
  const primary = (reasons.find((r) => r.code !== 'HIGH_DEMAND') ?? reasons[0])?.code ?? null;
  return {
    order_id: o.id,
    status: o.status,
    is_delayed: isDelayed,
    minutes_late: late,
    promised_at: promised ? new Date(promised).toISOString() : null,
    projected_delivery_at: projected ? new Date(projected).toISOString() : null,
    primary_reason: isDelayed || reasons.some((r) => r.code !== 'HIGH_DEMAND') ? primary : null,
    reasons,
    stage: view.eta?.stage ?? o.status.toLowerCase(),
  };
}
