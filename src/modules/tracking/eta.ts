import { config } from '../../config.js';
import { travelSeconds, type LatLng } from '../../geo.js';
import type { RiderLocation } from '../riders/locationStore.js';

export interface EtaInput {
  status: string;
  rider_id: string | null;
  pickup: LatLng;
  dropoff: LatLng;
  prep_minutes: number | null;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
}

export interface Eta {
  seconds: number;
  at: string;
  stage: 'awaiting_restaurant' | 'preparing' | 'finding_rider' | 'rider_to_restaurant' | 'rider_to_customer';
  breakdown: Record<string, number>;
  confidence: 'high' | 'medium' | 'low';
}

const FIND_RIDER_SECONDS = 60;
const TYPICAL_APPROACH_KM = 1.5;

export function computeEta(o: EtaInput, rider: RiderLocation | null, now = Date.now()): Eta | null {
  const { pickupHandlingSeconds: pickupS, dropoffHandlingSeconds: dropS } = config.eta;
  const prepS = (o.prep_minutes ?? config.eta.defaultPrepMinutes) * 60;
  const speed = rider?.speed_kmh ?? config.eta.defaultSpeedKmh;
  const legDeliver = travelSeconds(o.pickup, o.dropoff, speed) + dropS;
  const b: Record<string, number> = {};
  let stage: Eta['stage'];
  let confidence: Eta['confidence'] = 'medium';

  switch (o.status) {
    case 'PLACED':
      stage = 'awaiting_restaurant';
      b.restaurant_accept = 120; b.prep = prepS; b.find_rider = FIND_RIDER_SECONDS;
      b.pickup = pickupS; b.to_customer = legDeliver;
      confidence = 'low';
      break;
    case 'ACCEPTED': {
      stage = 'preparing';
      const acc = o.accepted_at ? new Date(o.accepted_at).getTime() : now;
      b.prep_remaining = Math.max(60, Math.round((acc + prepS * 1000 - now) / 1000));
      b.find_rider = FIND_RIDER_SECONDS; b.pickup = pickupS; b.to_customer = legDeliver;
      break;
    }
    case 'READY':
      if (!o.rider_id || !rider) {
        stage = o.rider_id ? 'rider_to_restaurant' : 'finding_rider';
        b.find_rider = o.rider_id ? 0 : FIND_RIDER_SECONDS;
        b.to_restaurant = Math.round((TYPICAL_APPROACH_KM * config.eta.roadFactor / speed) * 3600);
        b.pickup = pickupS; b.to_customer = legDeliver;
        confidence = 'low';
      } else {
        stage = 'rider_to_restaurant';
        b.to_restaurant = travelSeconds(rider, o.pickup, speed);
        b.pickup = pickupS; b.to_customer = legDeliver;
        confidence = rider.online ? 'high' : 'low';
      }
      break;
    case 'PICKED_UP':
      stage = 'rider_to_customer';
      b.to_customer = (rider ? travelSeconds(rider, o.dropoff, speed) : legDeliver) + dropS;
      confidence = rider?.online ? 'high' : 'low';
      break;
    default:
      return null;
  }
  const seconds = Math.max(0, Object.values(b).reduce((a, x) => a + x, 0));
  return { seconds, at: new Date(now + seconds * 1000).toISOString(), stage, breakdown: b, confidence };
}
