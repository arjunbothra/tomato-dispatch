import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { auth, me } from '../../auth.js';
import { Errors } from '../../errors.js';
import { redis, keys } from '../../redis.js';
import { publishOrder } from '../../events.js';
import { computeEta } from '../tracking/eta.js';
import { writeLocation, getLocation } from './locationStore.js';
import { acceptOffer, listOffers, rejectOffer, riderStatus } from '../dispatch/service.js';

const RiderParams = Type.Object({ id: Type.String({ format: 'uuid' }) });
const OfferParams = Type.Object({ id: Type.String({ format: 'uuid' }), offerId: Type.String({ format: 'uuid' }) });

function selfOrAdmin(req: any, riderId: string) {
  const u = me(req);
  if (u.role === 'admin') return;
  if (u.role !== 'rider' || u.id !== riderId) throw Errors.forbidden('Riders can only act as themselves');
}

export async function riderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    preHandler: auth('rider', 'admin'),
    preValidation: async (req) => {
      const b = req.body as Record<string, unknown> | undefined;
      if (b && b.lat === undefined && b.latitude !== undefined) b.lat = b.latitude;
      if (b && b.lng === undefined) b.lng = b.longitude ?? b.lon;
    },
    schema: {
      tags: ['riders'], summary: 'Ingest a rider location ping (every ~5s)',
      description: 'Writes go to Redis only (GEOADD + HSET + ZADD in one pipeline). Fans out live location and ETA to customers tracking the rider\'s active orders.',
      security: [{ bearer: [] }],
      params: RiderParams,
      body: Type.Object({
        lat: Type.Number({ minimum: -90, maximum: 90 }),
        lng: Type.Number({ minimum: -180, maximum: 180 }),
        heading: Type.Optional(Type.Number({ minimum: 0, maximum: 360 })),
        speed_kmh: Type.Optional(Type.Number({ minimum: 0, maximum: 200 })),
        accuracy_m: Type.Optional(Type.Number({ minimum: 0 })),
      }),
    },
  }, async (req) => {
    const { id } = req.params as { id: string };
    selfOrAdmin(req, id);
    const body = req.body as { lat: number; lng: number; heading?: number; speed_kmh?: number };
    const w = await writeLocation(id, body);
    if (w.activeOrders.length) {
      const loc = { rider_id: id, lat: body.lat, lng: body.lng, at: new Date(w.at).toISOString(), age_seconds: 0, online: true, speed_kmh: w.speed_kmh };
      const pipe = redis.pipeline();
      for (const oid of w.activeOrders) pipe.hgetall(keys.orderGeo(oid));
      const geos = (await pipe.exec()) ?? [];
      await Promise.all(w.activeOrders.map((oid, i) => {
        const g = geos[i]?.[1] as Record<string, string> | undefined;
        if (!g?.status) return null;
        const eta = computeEta({
          status: g.status, rider_id: id,
          pickup: { lat: +g.pickup_lat, lng: +g.pickup_lng }, dropoff: { lat: +g.dropoff_lat, lng: +g.dropoff_lng },
          prep_minutes: null, accepted_at: null, ready_at: null,
        }, loc);
        return publishOrder(oid, 'location', { order_id: oid, rider_id: id, lat: body.lat, lng: body.lng, heading: body.heading ?? null, at: loc.at, status: g.status, eta });
      }));
    }
    return { accepted: true, rider_id: id, at: new Date(w.at).toISOString(), active_orders: w.activeOrders.length };
  });

  app.get('/api/riders/:id', {
    preHandler: auth('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Rider status: online, load/capacity, last location', security: [{ bearer: [] }], params: RiderParams },
  }, async (req) => {
    const { id } = req.params as { id: string };
    selfOrAdmin(req, id);
    return riderStatus(id);
  });

  app.get('/api/riders/:id/offers', {
    preHandler: auth('rider', 'admin'),
    schema: { tags: ['dispatch'], summary: 'Open (pending, unexpired) offers for this rider', security: [{ bearer: [] }], params: RiderParams },
  }, async (req) => {
    const { id } = req.params as { id: string };
    selfOrAdmin(req, id);
    return { offers: await listOffers(id) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: auth('rider', 'admin'),
    schema: {
      tags: ['dispatch'], summary: 'Accept an offer (within 30s)',
      description: '200 with the assigned order. 410 OFFER_EXPIRED if the 30s window closed (the order goes to the next rider). 409 OFFER_NOT_PENDING if rejected/cancelled. Accepting an already-accepted offer again is idempotent.',
      security: [{ bearer: [] }], params: OfferParams,
    },
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    selfOrAdmin(req, id);
    return acceptOffer(id, offerId);
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    preHandler: auth('rider', 'admin'),
    schema: { tags: ['dispatch'], summary: 'Decline an offer; the order moves to the next rider immediately', security: [{ bearer: [] }], params: OfferParams },
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    selfOrAdmin(req, id);
    return rejectOffer(id, offerId);
  });

  app.get('/api/riders/:id/location', {
    preHandler: auth('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Last known location', security: [{ bearer: [] }], params: RiderParams },
  }, async (req) => {
    const { id } = req.params as { id: string };
    selfOrAdmin(req, id);
    const loc = await getLocation(id);
    if (!loc) throw Errors.notFound('Location');
    return loc;
  });
}
