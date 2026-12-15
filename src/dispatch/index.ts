/**
 * Dispatch worker (Milestone 3). Two BullMQ queues:
 *   dispatch       -> find, rank and offer riders for an order
 *   offer-timeout  -> nobody accepted in time: try again, wider
 *
 * The lock against double-assignment is NOT here — it's the atomic accept in the
 * API (POST /dispatch/offers/:id/accept). This worker only finds and offers; the
 * database decides who actually gets the order.
 */
import { Worker } from 'bullmq';
import { pool } from '../lib/db.js';
import type { Point } from '../lib/geo.js';
import { getEtaMatrix } from '../lib/maps-client.js';
import { createLogger } from '../lib/logger.js';
import {
  DISPATCH_QUEUE, OFFER_TIMEOUT_QUEUE,
  dispatchQueue, offerTimeoutQueue,
  type DispatchJob, type OfferTimeoutJob,
} from '../lib/queues.js';
import { createRedis, keys } from '../lib/redis.js';

const log = createLogger('dispatch');
const redis = createRedis();
const CITY = 'lagos';

type RiderRow = {
  id: number;
  rating: number;
  acceptance_rate: number;
  last_delivery_at: Date | null;
};

const idleMs = (d: Date | null) => (d ? Date.now() - new Date(d).getTime() : Infinity);

async function scheduleTimeout(job: DispatchJob, riderIds: number[]) {
  await offerTimeoutQueue.add(
    'offer-timeout',
    { orderId: job.orderId, riderIds, attempt: job.attempt, radiusKm: job.radiusKm },
    { delay: 25_000, jobId: `timeout-${job.orderId}-${job.attempt}` },
  );
}

async function dispatch(job: DispatchJob) {
  const { orderId, attempt, radiusKm } = job;

  // 1. Load the order; jobs can be stale, so only act on a preparing, unassigned one.
  const {
    rows: [order],
  } = await pool.query<{ status: string; rider_id: number | null; lng: number; lat: number }>(
    `SELECT o.status, o.rider_id,
            ST_X(r.location::geometry) AS lng, ST_Y(r.location::geometry) AS lat
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = $1`,
    [orderId],
  );
  if (!order || order.status !== 'preparing' || order.rider_id !== null) {
    log.info({ orderId, status: order?.status }, 'skip stale dispatch');
    return;
  }

  // 2. Nearby riders, nearest first.
  const found = (await redis.geosearch(
    keys.ridersGeo(CITY),
    'FROMLONLAT', order.lng, order.lat,
    'BYRADIUS', radiusKm, 'km',
    'ASC', 'COUNT', 30,
  )) as unknown as string[];
  const candidateIds = found.map(Number);
  if (candidateIds.length === 0) return scheduleTimeout(job, []);

  // Keep only riders who are available (Postgres) and still alive (Redis heartbeat).
  const { rows: available } = await pool.query<RiderRow>(
    `SELECT id, rating, acceptance_rate, last_delivery_at
       FROM riders WHERE id = ANY($1) AND status = 'available'`,
    [candidateIds],
  );
  const alive = await Promise.all(candidateIds.map((id) => redis.exists(keys.riderAlive(id))));
  const aliveSet = new Set(candidateIds.filter((_, i) => alive[i] === 1));
  const distanceRank = new Map(candidateIds.map((id, i) => [id, i]));
  const usable = available
    .filter((r) => aliveSet.has(r.id))
    .sort((a, b) => (distanceRank.get(a.id) ?? 0) - (distanceRank.get(b.id) ?? 0))
    .slice(0, 10);
  if (usable.length === 0) return scheduleTimeout(job, []);

  // 3. Road ETAs for the nearest ~10 in ONE matrix call (not ten calls).
  const posList = await redis.geopos(
    keys.ridersGeo(CITY),
    ...usable.map((r) => String(r.id)),
  );
  const origins: Point[] = posList.map((p, i) =>
    p ? { lng: Number(p[0]), lat: Number(p[1]) } : { lng: order.lng, lat: order.lat + distanceRank.get(usable[i].id)! * 0.0001 },
  );
  let etaSeconds: number[];
  try {
    const matrix = await getEtaMatrix(origins, [{ lat: order.lat, lng: order.lng }]);
    etaSeconds = matrix.map((row) => row[0] ?? Infinity);
  } catch (err) {
    // Milestone 4 hardens this; for now fall back to distance order.
    log.warn({ err: String(err) }, 'maps failed, ranking by distance');
    etaSeconds = usable.map((r) => (distanceRank.get(r.id) ?? 0) * 60);
  }

  // 4. Rank: ETA, then rating, then longest idle, then acceptance rate.
  const ranked = usable
    .map((r, i) => ({ r, eta: etaSeconds[i] ?? Infinity }))
    .sort(
      (a, b) =>
        a.eta - b.eta ||
        Number(b.r.rating) - Number(a.r.rating) ||
        idleMs(b.r.last_delivery_at) - idleMs(a.r.last_delivery_at) ||
        Number(b.r.acceptance_rate) - Number(a.r.acceptance_rate),
    )
    .map((x) => x.r.id);

  // 5. Offer to the top 3. The gateway forwards each offer to the rider's socket.
  const top = ranked.slice(0, 3);
  const message = JSON.stringify({ type: 'offer', orderId, expiresInMs: 25_000 });
  for (const riderId of top) await redis.publish(keys.riderOffers(riderId), message);
  log.info({ orderId, offered: top, attempt, radiusKm }, 'offered');

  // 6. If none of them accept, the timeout job tries again, wider.
  await scheduleTimeout(job, top);
}

async function onOfferTimeout(job: OfferTimeoutJob) {
  const {
    rows: [order],
  } = await pool.query<{ status: string; rider_id: number | null }>(
    `SELECT status, rider_id FROM orders WHERE id = $1`,
    [job.orderId],
  );
  // Someone accepted, or it's no longer dispatchable: nothing to do.
  if (!order || order.rider_id !== null || order.status !== 'preparing') return;

  const nextRadius = [3, 5, 8].find((r) => r > job.radiusKm);
  if (!nextRadius) {
    log.error({ orderId: job.orderId }, 'OPS ALERT: no rider after widening to the cap');
    return;
  }
  await dispatchQueue.add(
    'dispatch',
    { orderId: job.orderId, attempt: job.attempt + 1, radiusKm: nextRadius },
    { jobId: `dispatch-${job.orderId}-${job.attempt + 1}` },
  );
  log.info({ orderId: job.orderId, nextRadius }, 're-dispatching wider');
}

new Worker<DispatchJob>(DISPATCH_QUEUE, async (job) => dispatch(job.data), {
  connection: createRedis(),
  concurrency: 20,
}).on('failed', (job, err) =>
  log.error({ jobId: job?.id, err: err.message }, 'dispatch job failed'),
);

new Worker<OfferTimeoutJob>(OFFER_TIMEOUT_QUEUE, async (job) => onOfferTimeout(job.data), {
  connection: createRedis(),
  concurrency: 20,
}).on('failed', (job, err) =>
  log.error({ jobId: job?.id, err: err.message }, 'offer-timeout job failed'),
);

log.info('dispatch workers started');
