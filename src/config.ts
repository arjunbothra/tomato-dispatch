function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}
function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in production');
}

export const config = {
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5433/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6380',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret-change-me',
  jwtTtlSeconds: num('JWT_TTL_SECONDS', 7 * 24 * 3600),
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSeconds: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  evalEnabled: bool('EVAL_ENABLED', false),
  adminEmail: process.env.ADMIN_EMAIL ?? 'admin@tomato.local',
  adminPassword: process.env.ADMIN_PASSWORD ?? '',

  runApi: bool('RUN_API', true),
  runWorker: bool('RUN_WORKER', true),

  dispatch: {
    offerTtlSeconds: num('OFFER_TTL_SECONDS', 30),
    radiiKm: (process.env.DISPATCH_RADII_KM ?? '3,5,8,12').split(',').map(Number),
    retryDelayMs: num('DISPATCH_RETRY_MS', 3000),
    workerConcurrency: num('DISPATCH_CONCURRENCY', 16),
    candidateLimit: num('DISPATCH_CANDIDATES', 30),
    batchPickupKm: num('BATCH_PICKUP_KM', 0.5),
    batchDropoffKm: num('BATCH_DROPOFF_KM', 2.5),
  },
  riders: {
    offlineAfterSeconds: num('RIDER_OFFLINE_SECONDS', 60),
    defaultCapacity: num('RIDER_DEFAULT_CAPACITY', 2),
  },
  eta: {
    defaultSpeedKmh: num('ETA_SPEED_KMH', 22),
    roadFactor: num('ETA_ROAD_FACTOR', 1.3),
    pickupHandlingSeconds: num('ETA_PICKUP_SECONDS', 120),
    dropoffHandlingSeconds: num('ETA_DROPOFF_SECONDS', 60),
    defaultPrepMinutes: num('DEFAULT_PREP_MINUTES', 15),
  },
  rateLimit: {
    enabled: bool('RATE_LIMIT_ENABLED', true),
    perMinute: num('RATE_LIMIT_PER_MINUTE', 3000),
  },
  ai: {
    model: process.env.SUPPORT_MODEL ?? 'claude-opus-5-5',
    enabled: bool('AI_ENABLED', true),
  },
  sweepIntervalMs: num('SWEEP_INTERVAL_MS', 2000),
};
export type Config = typeof config;
