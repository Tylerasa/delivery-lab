import { Queue } from 'bullmq';
import { createRedis } from './redis.js';

export const DISPATCH_QUEUE = 'dispatch';
export const OFFER_TIMEOUT_QUEUE = 'offer-timeout';

export type DispatchJob = { orderId: number; attempt: number; radiusKm: number };
export type OfferTimeoutJob = { orderId: number; riderIds: number[]; attempt: number; radiusKm: number };

const connection = createRedis();

/** Add a job with `{ delay }` to schedule dispatch for later (prep time minus rider ETA). */
export const dispatchQueue = new Queue<DispatchJob>(DISPATCH_QUEUE, { connection });
export const offerTimeoutQueue = new Queue<OfferTimeoutJob>(OFFER_TIMEOUT_QUEUE, { connection });
