/**
 * Outbox relay (working): publishes outbox rows to Redis, then marks them published.
 *
 * Delivery is AT-LEAST-ONCE: if we crash after publishing but before marking the
 * row, it gets published again. So consumers must dedupe by event id. The
 * restaurant simulator (npm run sim:restaurant) reports any duplicate it sees.
 */
import { pool } from '../lib/db.js';
import { createLogger } from '../lib/logger.js';
import { createRedis, keys } from '../lib/redis.js';

const log = createLogger('outbox-relay');
const redis = createRedis();

type OutboxRow = { id: number; topic: string; payload: { orderId: number; restaurantId: number } };

async function tick(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, topic, payload FROM outbox
       WHERE published_at IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED`,
    );
    for (const row of rows) {
      const message = JSON.stringify({ eventId: row.id, topic: row.topic, ...row.payload });
      if (row.topic === 'order.paid') {
        await redis.publish(keys.restaurantOrders(row.payload.restaurantId), message);
        await redis.publish('restaurants:all', message); // the simulator listens here
      }
      await client.query('UPDATE outbox SET published_at = now() WHERE id = $1', [row.id]);
    }
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function runOutboxRelay(signal: AbortSignal) {
  log.info('outbox relay started');
  while (!signal.aborted) {
    try {
      const n = await tick();
      if (n === 0) await new Promise((r) => setTimeout(r, 300));
    } catch (err) {
      log.error({ err: String(err) }, 'relay tick failed');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
