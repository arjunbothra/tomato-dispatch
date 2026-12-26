import { Worker } from 'bullmq';
import { config } from './config.js';
import { bullConnection } from './redis.js';
import { DISPATCH_QUEUE } from './queue.js';
import { dispatchOrder, expireOffer, reconcile, computeSurge } from './modules/dispatch/service.js';
import { sweepOffline, onlineRiderIds } from './modules/riders/locationStore.js';
import { publishRider } from './events.js';

export function startWorker() {
  const worker = new Worker(DISPATCH_QUEUE, async (job) => {
    if (job.name === 'dispatch') return dispatchOrder(job.data.orderId);
    if (job.name === 'offer-timeout') {
      // if the job fired a bit early, reconcile() expires the offer on its next pass
      return expireOffer(job.data.offerId);
    }
    return 'unknown_job';
  }, { connection: bullConnection(), concurrency: config.dispatch.workerConcurrency });
  worker.on('failed', (job, err) => console.error(`[worker] ${job?.name} ${job?.id} failed:`, err.message));

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const gone = await sweepOffline();
      for (const id of gone) await publishRider(id, 'offline', { rider_id: id });
      await reconcile();
      await computeSurge(await onlineRiderIds());
    } catch (e: any) {
      console.error('[sweeper]', e.message);
    } finally {
      running = false;
    }
  }, config.sweepIntervalMs);

  return async () => { clearInterval(timer); await worker.close(); };
}
