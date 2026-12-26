import { config } from './config.js';
import { migrate, pool } from './db.js';
import { buildApp } from './app.js';
import { startWorker } from './worker.js';
import { ensureAdmin } from './modules/auth/routes.js';
import { redis, redisSub } from './redis.js';
import { dispatchQueue } from './queue.js';

async function main() {
  await migrate();
  await ensureAdmin(config.adminEmail, config.adminPassword);
  const stops: Array<() => Promise<unknown>> = [];

  if (config.runWorker) {
    stops.push(startWorker());
    console.log('[tomato] dispatch worker started');
  }
  if (config.runApi) {
    const app = await buildApp();
    await app.listen({ port: config.port, host: config.host });
    console.log(`[tomato] API listening on :${config.port} (docs at /docs, eval hooks ${config.evalEnabled ? 'ON' : 'off'})`);
    stops.unshift(() => app.close());
  }

  const shutdown = async () => {
    console.log('[tomato] shutting down');
    for (const s of stops) await s().catch(() => {});
    await dispatchQueue().close().catch(() => {});
    await pool.end().catch(() => {});
    redis.disconnect(); redisSub.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
