/**
 * WebSocket gateway. Two copies run behind nginx (ws://localhost:8080), so a rider
 * and the customer tracking them usually land on different instances. Redis pub/sub
 * is the bridge between the instances.
 *
 * Connect as:
 *   rider:    ws://localhost:8080/?role=rider&riderId=42
 *   customer: ws://localhost:8080/?role=customer&customerId=7
 *
 * Messages (JSON):
 *   rider -> gateway     { type: 'location', lat, lng, orderId? }
 *   rider -> gateway     { type: 'status', status: 'available' | 'offline' }
 *   customer -> gateway  { type: 'track', orderId }
 *   gateway -> customer  { type: 'location', riderId, lat, lng, at }
 *   gateway -> rider     { type: 'offer', orderId, expiresInMs }
 */
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from '../lib/config.js';
import { pool } from '../lib/db.js';
import { createLogger } from '../lib/logger.js';
import { createRedis, keys } from '../lib/redis.js';

const log = createLogger('gateway');
const redis = createRedis();      // normal commands (GEOADD, SET, GET, PUBLISH)
const subscriber = createRedis(); // SUBSCRIBE / PSUBSCRIBE only
const CITY = 'lagos';

type Conn =
  | { role: 'rider'; riderId: number; ws: WebSocket }
  | { role: 'customer'; customerId: number; ws: WebSocket; tracking: Set<number> };

const riders = new Map<number, Conn & { role: 'rider' }>();
const customers = new Set<Conn & { role: 'customer' }>();

// How many customers on THIS instance are tracking each order (refcount, so we
// subscribe once and unsubscribe when the last watcher leaves).
const orderWatchers = new Map<number, number>();

const lastPosKey = (orderId: number) => `order:${orderId}:pos`;

/** A rider sent a location: update the geo index + heartbeat, and fan out if on a job. */
async function onRiderLocation(
  riderId: number,
  msg: { lat: number; lng: number; orderId?: number },
) {
  // GEOADD overwrites the rider's previous position in the per-city index.
  await redis.geoadd(keys.ridersGeo(CITY), msg.lng, msg.lat, String(riderId));
  await redis.set(keys.riderAlive(riderId), '1', 'EX', 60); // heartbeat
  if (msg.orderId) {
    const payload = JSON.stringify({
      type: 'location',
      riderId,
      lat: msg.lat,
      lng: msg.lng,
      at: Date.now(),
    });
    // Keep the latest so a customer who starts tracking gets a snapshot at once.
    await redis.set(lastPosKey(msg.orderId), payload, 'EX', 300);
    await redis.publish(keys.orderChannel(msg.orderId), payload);
  }
}

/** Mark the rider available/offline in Postgres and in Redis. */
async function onRiderStatus(riderId: number, status: 'available' | 'offline') {
  await pool.query(`UPDATE riders SET status = $2 WHERE id = $1`, [riderId, status]);
  if (status === 'offline') {
    await redis.zrem(keys.ridersGeo(CITY), String(riderId));
    await redis.del(keys.riderAlive(riderId));
  }
}

/** A customer wants to follow an order: check ownership, snapshot, then subscribe. */
async function onCustomerTrack(conn: Conn & { role: 'customer' }, orderId: number) {
  const { rows } = await pool.query(
    `SELECT 1 FROM orders WHERE id = $1 AND customer_id = $2`,
    [orderId, conn.customerId],
  );
  if (rows.length === 0) {
    conn.ws.send(JSON.stringify({ type: 'error', error: 'not your order' }));
    return;
  }
  conn.tracking.add(orderId);
  const snap = await redis.get(lastPosKey(orderId));
  if (snap) conn.ws.send(snap);

  const n = orderWatchers.get(orderId) ?? 0;
  if (n === 0) await subscriber.subscribe(keys.orderChannel(orderId));
  orderWatchers.set(orderId, n + 1);
}

// Order locations: forward to the customers on this instance tracking that order.
subscriber.on('message', (channel, message) => {
  const m = /^order:(\d+)$/.exec(channel);
  if (!m) return;
  const orderId = Number(m[1]);
  for (const c of customers) if (c.tracking.has(orderId)) safeSend(c.ws, message);
});

// Rider offers: every gateway hears every offer (low volume) and forwards it to
// the one rider connected here, if any.
subscriber.on('pmessage', (_pattern, channel, message) => {
  const m = /^rider:(\d+):offers$/.exec(channel);
  if (!m) return;
  const rider = riders.get(Number(m[1]));
  if (rider) safeSend(rider.ws, message);
});
await subscriber.psubscribe('rider:*:offers');

function safeSend(ws: WebSocket, data: string) {
  if (ws.readyState === 1) ws.send(data); // 1 = OPEN
}

/** Drop the connection and release any order subscriptions it was the last to hold. */
function onClose(conn: Conn) {
  if (conn.role === 'rider') {
    riders.delete(conn.riderId);
    return;
  }
  customers.delete(conn);
  for (const orderId of conn.tracking) {
    const n = (orderWatchers.get(orderId) ?? 1) - 1;
    if (n <= 0) {
      orderWatchers.delete(orderId);
      void subscriber.unsubscribe(keys.orderChannel(orderId));
    } else {
      orderWatchers.set(orderId, n);
    }
  }
}

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ port: config.port, host: '0.0.0.0' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const role = url.searchParams.get('role');
  let conn: Conn;

  if (role === 'rider') {
    const riderId = Number(url.searchParams.get('riderId'));
    conn = { role: 'rider', riderId, ws };
    riders.set(riderId, conn);
  } else if (role === 'customer') {
    const customerId = Number(url.searchParams.get('customerId'));
    conn = { role: 'customer', customerId, ws, tracking: new Set() };
    customers.add(conn);
  } else {
    ws.close(4000, 'role must be rider or customer');
    return;
  }

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (conn.role === 'rider' && msg.type === 'location') await onRiderLocation(conn.riderId, msg);
      else if (conn.role === 'rider' && msg.type === 'status') await onRiderStatus(conn.riderId, msg.status);
      else if (conn.role === 'customer' && msg.type === 'track') await onCustomerTrack(conn, Number(msg.orderId));
    } catch (err) {
      log.warn({ err: String(err) }, 'bad message');
    }
  });

  ws.on('close', () => onClose(conn));
});

setInterval(() => {
  log.info({ riders: riders.size, customers: customers.size }, 'connections');
}, 15_000).unref();

log.info(`gateway ${config.instanceId} on :${config.port}`);
