/**
 * Restaurant simulator (working): the "did the restaurant get it exactly once?" checker.
 *   npm run sim:restaurant
 *
 * Listens to every order.paid event and shouts if any order arrives twice.
 * With the outbox relay being at-least-once, a duplicate here means your
 * consumer-side dedupe is missing, or the worker wrote two outbox rows.
 */
import { createRedis } from '../lib/redis.js';

const sub = createRedis();
const seenOrders = new Map<number, number>();
let received = 0;
let duplicates = 0;

await sub.subscribe('restaurants:all');
sub.on('message', (_channel, message) => {
  const event = JSON.parse(message) as { eventId: number; orderId: number; restaurantId: number };
  received++;
  const times = (seenOrders.get(event.orderId) ?? 0) + 1;
  seenOrders.set(event.orderId, times);
  if (times > 1) {
    duplicates++;
    console.log(`DUPLICATE: order ${event.orderId} received ${times} times (event ${event.eventId})`);
  }
});

setInterval(() => {
  console.log(`[restaurant] events=${received} unique orders=${seenOrders.size} duplicates=${duplicates}`);
}, 5000);
console.log('listening for order.paid events...');
