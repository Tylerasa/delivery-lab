/**
 * WebSocket gateway. Two copies run behind nginx (ws://localhost:8080), so a rider
 * and the customer tracking them usually land on different instances.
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
 *
 * The connection plumbing works. The Redis parts are yours (Milestone 2).
 */
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from '../lib/config.js';
import { createLogger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';

const log = createLogger('gateway');
const redis = createRedis();      // normal commands (GEOADD, SET, GET, PUBLISH)
const subscriber = createRedis(); // SUBSCRIBE only

type Conn =
  | { role: 'rider'; riderId: number; ws: WebSocket }
  | { role: 'customer'; customerId: number; ws: WebSocket; tracking: Set<number> };

const riders = new Map<number, Conn & { role: 'rider' }>();
const customers = new Set<Conn & { role: 'customer' }>();

/**
 * TODO(you): a rider sent a location.
 *  - GEOADD keys.ridersGeo('lagos') lng lat riderId   (overwrites their old position)
 *  - SET keys.riderAlive(riderId) 1 EX 60             (heartbeat; see the sweeper idea)
 *  - if they're on an order: PUBLISH keys.orderChannel(orderId) with the position,
 *    and store the latest position so a new watcher gets a snapshot straight away
 */
async function onRiderLocation(riderId: number, msg: { lat: number; lng: number; orderId?: number }) {
  void redis; void riderId; void msg;
}

/** TODO(you): mark the rider available/offline in Postgres and in Redis. */
async function onRiderStatus(riderId: number, status: 'available' | 'offline') {
  void riderId; void status;
}

/**
 * TODO(you): a customer wants to follow an order.
 *  - check this customer owns the order (Postgres)
 *  - send the latest known position immediately (the snapshot)
 *  - SUBSCRIBE keys.orderChannel(orderId) if this instance isn't subscribed yet
 *    (reference-count: two customers on one order = one subscription)
 */
async function onCustomerTrack(conn: Conn & { role: 'customer' }, orderId: number) {
  void conn; void orderId;
}

/**
 * TODO(you): fan out messages from Redis.
 *  - order:<id>            -> every customer on THIS instance tracking that order
 *  - rider:<id>:offers     -> that rider's socket, if they're connected here
 */
subscriber.on('message', (channel, message) => {
  void channel; void message;
});

/** TODO(you): unsubscribe from channels nobody on this instance needs any more. */
function onClose(conn: Conn) {
  if (conn.role === 'rider') riders.delete(conn.riderId);
  else customers.delete(conn);
}

// ---------------------------------------------------------------------------
// Plumbing (working)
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
