import { Queue } from 'bullmq';
import { bullConnection } from './redis.js';

export const DISPATCH_QUEUE = 'dispatch';

let _queue: Queue | null = null;
export function dispatchQueue(): Queue {
  if (!_queue) {
    _queue = new Queue(DISPATCH_QUEUE, {
      connection: bullConnection(),
      defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 1000, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
    });
  }
  return _queue;
}

export async function enqueueDispatch(orderId: string, reason: string, delayMs = 0) {
  await dispatchQueue().add('dispatch', { orderId, reason }, { delay: delayMs });
}

export async function enqueueOfferTimeout(offerId: string, delayMs: number) {
  await dispatchQueue().add('offer-timeout', { offerId }, { delay: delayMs, jobId: `offer-timeout-${offerId}` });
}
