import { getLocation, type RiderLocation } from '../riders/locationStore.js';
import { computeEta, type Eta } from '../tracking/eta.js';

export type OrderRow = Record<string, any> & {
  id: string; status: string; total: number; rider_id: string | null;
};

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

export function etaInput(o: OrderRow) {
  return {
    status: o.status,
    rider_id: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    prep_minutes: o.prep_minutes,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
  };
}

export function serializeOrder(o: OrderRow, rider: RiderLocation | null = null, eta: Eta | null = null) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    subtotal: Number(o.subtotal),
    delivery_fee: Number(o.delivery_fee),
    surge_multiplier: Number(o.surge_multiplier),
    currency: o.currency,
    items: o.items,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    payment_status: o.payment_status,
    dispatch_status: o.dispatch_status,
    batch_id: o.batch_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    notes: o.notes ?? null,
    prep_minutes: o.prep_minutes,
    cancel_reason: o.cancel_reason ?? null,
    promised_at: iso(o.promised_at),
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
    timestamps: {
      paid_at: iso(o.paid_at),
      accepted_at: iso(o.accepted_at),
      ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at),
      cancelled_at: iso(o.cancelled_at),
    },
    rider: rider
      ? { id: rider.rider_id, lat: rider.lat, lng: rider.lng, last_seen_at: rider.at, online: rider.online }
      : null,
    eta,
  };
}

export async function orderView(o: OrderRow) {
  const rider = o.rider_id && ['READY', 'PICKED_UP'].includes(o.status) ? await getLocation(o.rider_id) : null;
  return serializeOrder(o, rider, computeEta(etaInput(o), rider));
}
