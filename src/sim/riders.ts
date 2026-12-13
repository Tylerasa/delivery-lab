/**
 * Rider simulator (working).
 *   npm run sim:riders -- 2000          # 2000 riders, ping every 4s
 *   npm run sim:riders -- 2000 3000     # ping every 3s
 *
 * Each rider connects to the gateway, goes 'available', wanders around Lagos,
 * and accepts ~70% of offers after 1-5 seconds (so concurrent accepts really happen).
 * Rider ids 1..N must exist: run `npm run seed` first.
 */
import WebSocket from 'ws';
import { config, LAGOS } from '../lib/config.js';
import { randomPointNear, type Point } from '../lib/geo.js';

const count = Number(process.argv[2] ?? 500);
const intervalMs = Number(process.argv[3] ?? 4000);
const stats = { connected: 0, pings: 0, offers: 0, won: 0, lost: 0, errors: 0 };

function startRider(riderId: number) {
  let pos: Point = randomPointNear(LAGOS, 12);
  let currentOrder: number | undefined;
  const ws = new WebSocket(`${config.gatewayUrl}/?role=rider&riderId=${riderId}`);

  ws.on('open', () => {
    stats.connected++;
    ws.send(JSON.stringify({ type: 'status', status: 'available' }));
    const timer = setInterval(() => {
      // small random walk, ~100m per ping
      pos = { lat: pos.lat + (Math.random() - 0.5) * 0.002, lng: pos.lng + (Math.random() - 0.5) * 0.002 };
      ws.send(JSON.stringify({ type: 'location', lat: pos.lat, lng: pos.lng, orderId: currentOrder }));
      stats.pings++;
    }, intervalMs + Math.random() * 500);
    ws.on('close', () => { clearInterval(timer); stats.connected--; });
  });

  ws.on('message', async (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'offer' || currentOrder) return;
    stats.offers++;
    if (Math.random() > 0.7) return; // ignore some offers, like real riders
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 4000));
    const res = await fetch(`${config.apiUrl}/dispatch/offers/${msg.orderId}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riderId }),
    }).catch(() => undefined);
    if (res?.ok) { stats.won++; currentOrder = msg.orderId; }
    else if (res?.status === 409) stats.lost++;
    else stats.errors++;
  });

  ws.on('error', () => { stats.errors++; });
}

// Stagger connections so we don't open thousands of sockets in one tick
for (let i = 1; i <= count; i++) {
  setTimeout(() => startRider(i), i * 5);
}

setInterval(() => {
  console.log(`[riders] connected=${stats.connected} pings=${stats.pings} offers=${stats.offers} won=${stats.won} lost=${stats.lost} errors=${stats.errors}`);
}, 5000);
