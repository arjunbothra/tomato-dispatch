# Tomato Dispatch

Backend for a food delivery service in one city: orders, payments, rider locations, dispatch to the nearest free rider, live tracking and an AI support endpoint.

Node 22, TypeScript, Fastify, Postgres, Redis (GEO + pub/sub + BullMQ), Claude for support.

Live: https://tomato-dispatch-qxbz.onrender.com

- API docs: `/docs`
- Minimal frontend: `/app` (customer, restaurant and rider side by side)
- Live ops map: `/demo`

## Running it

```bash
docker compose up -d postgres redis
npm install
npm run dev
```

`npm run dev` turns on the eval hooks. Tables are created on startup.

Tests run against a running server (`API_URL`, default `http://localhost:3000`):

```bash
npm test
SLOW=1 npm test   # also runs the 60s offline-detection test
```

Simulator (100 riders, 300 orders placed over 2 minutes, full lifecycle):

```bash
npm run simulate -- --riders 100 --orders 300 --window 120 --speed 300
```

Riders ping every 5s and accept about 85% of offers so the timeout path gets exercised too. At the end it prints a summary and checks `/api/admin/invariants`. Last run against the live deployment: 300/300 delivered, 0 double assignments, max 2 orders per rider, 0 server errors, ready-to-assigned p50 4.2s.

## Layout

One deployable. `RUN_API` and `RUN_WORKER` let you split it into two processes.

```
src/
  app.ts, index.ts, worker.ts
  modules/
    orders/      state machine, idempotent create
    payments/    webhook verification
    riders/      location pings, offers API
    dispatch/    offers, timeouts, reconcile, batching, surge
    tracking/    SSE + ETA
    support/     Claude agent, delay classification
    eval/        test hooks
    demo/        /app and /demo pages
```

Dispatch never runs in the request. Marking an order `READY` enqueues a job; the worker sends the offer and schedules a 30s timeout job.

## API

Errors always look like this:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "...", "details": {}, "request_id": "..." } }
```

Auth is a JWT bearer token with a `role` claim (customer, restaurant, rider, admin).

| Method | Path | Notes |
|---|---|---|
| POST | `/api/orders` | Customer. Needs `Idempotency-Key`. 201 on create, 200 with `Idempotent-Replayed: true` on a repeat, 422 if the key is reused with a different body |
| GET | `/api/orders/:id` | Includes `id`, `status`, `total`, `rider`, `eta` |
| POST | `/api/orders/:id/status` | `{"status": "...", "reason?": "..."}` |
| GET | `/api/orders/:id/track` | SSE, see below |
| POST | `/api/riders/:id/location` | `{"lat", "lng"}` (`latitude`/`longitude` also accepted) |
| GET | `/api/riders/:id/offers` | `{"offers": [{"offer_id", "order_id", ...}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | 200, 410 if expired, 409 if no longer open |
| POST | `/api/riders/:id/offers/:offerId/reject` | |
| POST | `/api/payments/webhook` | `X-Signature: t=...,v1=...` |
| POST | `/api/support/ask` | `{"question", "order_id?"}` |
| GET | `/api/admin/delays`, `/api/admin/invariants` | Admin |
| POST | `/api/eval/actors`, `/api/eval/admin` | Only when `EVAL_ENABLED=true` |

Order body: `{"restaurant_id", "items": [{"name", "quantity", "price"}], "dropoff": {"lat", "lng"}}`. There's no menu service, so items without a price get a default price, and if `dropoff` is missing the customer's saved address is used.

### Order states

PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, plus CANCELLED.

- ACCEPTED: restaurant, only after payment succeeded (409 `PAYMENT_NOT_CONFIRMED` otherwise)
- READY: restaurant; starts dispatch
- PICKED_UP / DELIVERED: the assigned rider
- CANCELLED: customer while PLACED, restaurant while PLACED or ACCEPTED, admin any time before delivery

Anything else returns 409 `ILLEGAL_TRANSITION` along with the allowed next states. Status values are case-insensitive.

### Tracking (SSE)

`GET /api/orders/:id/track`, with a bearer header or `?token=` (for `EventSource`).

Events: `snapshot` on connect, then `status`, `rider_assigned`, `location` (every rider ping, with a fresh ETA), `dispatch`, `eta` (every 15s), and `end` after delivery or cancellation. Data is always JSON.

The ETA adds up the remaining legs: prep time left, rider to restaurant, pickup, restaurant to customer, hand-off. Distances use haversine × 1.3 for roads. Speed is the rider's observed speed averaged over recent pings.

### Payments

- The HMAC is checked over the raw body with a constant-time compare. Bad or missing signature: 401.
- Timestamps older than 5 minutes are rejected (401 `SIGNATURE_EXPIRED`).
- The event id is a primary key, inserted in the same transaction as the order update. Sending the same event again returns 409 `DUPLICATE_EVENT` and changes nothing, even when the copies arrive concurrently.
- The amount has to match the order total.

I chose 409 for replays because the brief says replays should be rejected. A real provider would usually want a 200 there so it stops retrying.

### Support

`POST /api/support/ask` runs Claude with tools that read the order (`get_order_status`, `get_live_tracking`, `get_delay_analysis`, `get_order_timeline`, `list_my_recent_orders`). The tools run as the calling user, so a customer can't get at someone else's order through the prompt.

After the model answers, the server compares any status it claims ("delivered", "on its way", ...) with the real one. On a mismatch, the answer is replaced with a templated one built from the data. Every response includes `facts`, `delay` and `tool_calls`, so you can check what the answer was based on. Without `ANTHROPIC_API_KEY`, the same tools feed a rules-based answer.

Delay reasons for ops come from a deterministic classifier (`PAYMENT_PENDING`, `KITCHEN_PREP_OVERRUN`, `NO_RIDER_AVAILABLE`, `RIDER_OFFERS_DECLINED`, `RIDER_OFFLINE`, ...). `GET /api/admin/delays` groups them.

## Design notes

### Double assignment

- Everything that can change an order's rider (offer, accept, expire, reject, cancel) runs in a transaction that starts with `SELECT ... FOR UPDATE` on the order row, then re-checks `status = READY` and `rider_id IS NULL`. Locks are always taken order → offer → rider.
- Partial unique indexes allow one `PENDING` and one `ACCEPTED` offer per order, so even a code path that skipped the lock would hit a constraint error.
- `riders.load` counts open offers plus carried orders. An offer is only created if `UPDATE riders SET load = load + 1 WHERE load < capacity` matches a row, and a CHECK constraint backs that up. Because capacity is reserved when the offer is sent, a rider can't go over capacity by accepting several offers at once.

### Accepting after the timeout

Each offer gets a delayed job at `expires_at` that expires it, frees the rider's capacity and re-dispatches the order. Riders who let it expire are skipped for that order for 2 minutes.

If an accept comes in late, it's checked against `expires_at` using the database clock. Either the job already expired the offer, or the accept handler expires it itself in the same transaction. Both cases return 410 and the order moves on. A reconcile loop every 2s catches anything a lost job missed.

### Location writes

Pings never touch Postgres. Each one is a single Redis `MULTI`: `GEOADD` (nearest-rider index), `HSET` (last position and speed), `ZADD` (last-seen time), plus `SMEMBERS` to find orders being tracked. The JWT is enough to authorize a ping, so there's no database lookup.

- Finding riders is `GEOSEARCH ... ASC COUNT k`, then a single Postgres query to filter by capacity.
- Riders silent for 60s are removed by a `ZRANGEBYSCORE` sweep, and searches also skip stale riders.
- 10k riders pinging every 5s is about 2k pings/s, easy for one Redis. Past that, shard the geo set by area.

### Bonus

- Batching: a rider already holding a READY order from about the same restaurant, with a nearby drop-off, is preferred. Capacity still applies.
- Surge: unassigned demand vs spare online capacity gives a 1.0–2.0 multiplier on the delivery fee. Dispatch also searches wider during surge.
- Rate limiting: per user (per IP without a token), backed by Redis. `/api/support/ask` gets a lower limit.

## Deploying

`render.yaml` sets up the web service, Postgres and Redis on Render's free plans. In the Render dashboard choose New → Blueprint and pick this repo. It sets `EVAL_ENABLED=true`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` and a random `JWT_SECRET`. `ANTHROPIC_API_KEY` is optional; without it support answers come from the rules-based fallback.

Free web services sleep after about 15 minutes without traffic. To keep it awake, add a repository variable `RENDER_URL` (Settings → Secrets and variables → Actions → Variables) with the service URL; the `keep-awake` workflow then pings `/health` every 10 minutes.

Any other host works too: build the `Dockerfile` and set the env vars below.

| Env | Default |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | local compose ports |
| `JWT_SECRET` | required in production |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` |
| `EVAL_ENABLED` | `false` |
| `ANTHROPIC_API_KEY` | unset (rules-based support) |
| `OFFER_TTL_SECONDS` | 30 |
| `RIDER_OFFLINE_SECONDS` | 60 |
| `RATE_LIMIT_PER_MINUTE` | 3000 |

## Eval hook notes

`/api/eval/actors` puts restaurants exactly at `near` and gives customers a saved address 1–4 km away. Riders start offline until their first location ping, so a nearest-rider test isn't thrown off by made-up positions. Pass `seed_rider_locations: true` to place them randomly instead.
