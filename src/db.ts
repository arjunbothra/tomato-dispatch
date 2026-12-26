import pg from 'pg';
import { config } from './config.js';

// numeric -> JS number (amounts are small; we keep 2dp in SQL)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// bigint counts -> number
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX ?? 20),
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

export type Db = pg.Pool | pg.PoolClient;

export async function q<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool) {
  return db.query<T>(text, params as any[]);
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err: any) {
      await c.query('ROLLBACK').catch(() => {});
      if (RETRYABLE.has(err?.code) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * (attempt + 1)));
        continue;
      }
      throw err;
    } finally {
      c.release();
    }
  }
}

export const SCHEMA = /* sql */ `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id            uuid PRIMARY KEY REFERENCES users(id),
  name          text NOT NULL,
  lat           double precision NOT NULL,
  lng           double precision NOT NULL,
  prep_minutes  int NOT NULL DEFAULT 15
);

CREATE TABLE IF NOT EXISTS customers (
  id   uuid PRIMARY KEY REFERENCES users(id),
  lat  double precision,
  lng  double precision
);

-- load = pending offers + orders being carried
CREATE TABLE IF NOT EXISTS riders (
  id          uuid PRIMARY KEY REFERENCES users(id),
  capacity    int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load        int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES customers(id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
  dispatch_status  text NOT NULL DEFAULT 'NOT_READY' CHECK (dispatch_status IN ('NOT_READY','SEARCHING','OFFERED','ASSIGNED','DONE','CANCELLED')),
  items            jsonb NOT NULL DEFAULT '[]',
  subtotal         numeric(10,2) NOT NULL,
  delivery_fee     numeric(10,2) NOT NULL,
  surge_multiplier numeric(4,2) NOT NULL DEFAULT 1,
  total            numeric(10,2) NOT NULL,
  currency         text NOT NULL DEFAULT 'INR',
  pickup_lat       double precision NOT NULL,
  pickup_lng       double precision NOT NULL,
  dropoff_lat      double precision NOT NULL,
  dropoff_lng      double precision NOT NULL,
  notes            text,
  prep_minutes     int,
  promised_at      timestamptz,
  dispatch_attempts int NOT NULL DEFAULT 0,
  last_dispatch_at timestamptz,
  batch_id         uuid,
  cancel_reason    text,
  cancelled_by     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  CONSTRAINT rider_only_after_ready CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_unassigned_ready_idx ON orders (last_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  uuid NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_km  double precision,
  batched_with uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_idx ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id     text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid,
  amount       numeric(10,2),
  signed_at    bigint NOT NULL,
  outcome      text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_role text,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);
`;

export async function migrate() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query(SCHEMA);
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    c.release();
  }
}
