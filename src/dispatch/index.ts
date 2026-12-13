/**
 * Dispatch worker (Milestone 3). Two BullMQ queues:
 *   dispatch       -> find, rank and offer riders for an order
 *   offer-timeout  -> nobody accepted in time: try again, wider, with a bonus
 */
import { Worker } from 'bullmq';
import { createLogger } from '../lib/logger.js';
import {
  DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE,
  type DispatchJob, type OfferTimeoutJob,
} from '../lib/queues.js';
import { createRedis } from '../lib/redis.js';

const log = createLogger('dispatch');

/**
 * TODO(you):
 *  1. Load the order; skip unless it's 'preparing' and has no rider (jobs can be stale).
 *  2. GEOSEARCH keys.ridersGeo('lagos') FROMLONLAT <restaurant> BYRADIUS radiusKm km
 *     ASC COUNT 30. Keep only riders who are available and still alive.
 *  3. Get road ETAs for the nearest ~10 from getEtaMatrix() (one matrix call, not 10).
 *  4. Rank: ETA first, then rating, time since last delivery, acceptance rate.
 *  5. PUBLISH an offer to the top 3 (keys.riderOffers(id)); the gateway forwards it.
 *  6. offerTimeoutQueue.add(..., { delay: 25_000 }).
 */
async function dispatch(job: DispatchJob) {
  void job;
  throw new Error('TODO(you): dispatch not implemented');
}

/**
 * TODO(you): if the order still has no rider, widen the radius (3 -> 5 -> 8 km, then
 * stop), add a bonus, and dispatch again. Past the cap: log an ops alert and mark it.
 */
async function onOfferTimeout(job: OfferTimeoutJob) {
  void job;
}

new Worker<DispatchJob>(DISPATCH_QUEUE, async (job) => dispatch(job.data), { connection: createRedis(), concurrency: 20 })
  .on('failed', (job, err) => log.error({ jobId: job?.id, err: err.message }, 'dispatch job failed'));

new Worker<OfferTimeoutJob>(OFFER_TIMEOUT_QUEUE, async (job) => onOfferTimeout(job.data), { connection: createRedis(), concurrency: 20 })
  .on('failed', (job, err) => log.error({ jobId: job?.id, err: err.message }, 'offer-timeout job failed'));

log.info('dispatch workers started');
