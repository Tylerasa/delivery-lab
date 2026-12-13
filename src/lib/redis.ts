import { Redis } from 'ioredis';
import { config } from './config.js';

/**
 * Create a new Redis connection. A connection that SUBSCRIBEs can't run other
 * commands, so pub/sub code needs its own connection: call this twice.
 * maxRetriesPerRequest: null is required by BullMQ.
 */
export function createRedis(): Redis {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

/** Key and channel names, kept in one place so services agree on them. */
export const keys = {
  ridersGeo: (city: string) => `riders:geo:${city}`,
  riderAlive: (riderId: number) => `rider:${riderId}:alive`,
  riderOffers: (riderId: number) => `rider:${riderId}:offers`,
  orderChannel: (orderId: number) => `order:${orderId}`,
  restaurantOrders: (restaurantId: number) => `restaurant:${restaurantId}:orders`,
  menu: (restaurantId: number) => `menu:${restaurantId}`,
  menuUnavailable: (restaurantId: number) => `menu:${restaurantId}:unavailable`,
};
