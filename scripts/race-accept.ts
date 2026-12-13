// Milestone 3 proof: fire 50 simultaneous accepts at one order.
//   npm run race:accept -- <orderId>
// Resets the order (status 'preparing', no rider) and riders 1-50 (available) first.
// PASS = exactly one 200, the order has that rider, and exactly one of them is busy.
import { config } from '../src/lib/config.js';
import { pool } from '../src/lib/db.js';

const orderId = Number(process.argv[2]);
if (!orderId) {
  console.error('usage: npm run race:accept -- <orderId>');
  process.exit(1);
}

const riderIds = Array.from({ length: 50 }, (_, i) => i + 1);
await pool.query(`UPDATE orders SET status = 'preparing', rider_id = NULL WHERE id = $1`, [orderId]);
await pool.query(`UPDATE riders SET status = 'available' WHERE id = ANY($1)`, [riderIds]);

const responses = await Promise.all(
  riderIds.map((riderId) =>
    fetch(`${config.apiUrl}/dispatch/offers/${orderId}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ riderId }),
    }).then((r) => ({ riderId, status: r.status })),
  ),
);

if (responses.every((r) => r.status === 501)) {
  console.log('accept route returns 501: build POST /dispatch/offers/:orderId/accept first (Milestone 3)');
  await pool.end();
  process.exit(1);
}

const winners = responses.filter((r) => r.status === 200);
const conflicts = responses.filter((r) => r.status === 409).length;
const other = responses.length - winners.length - conflicts;
const { rows: [order] } = await pool.query('SELECT rider_id FROM orders WHERE id = $1', [orderId]);
const { rows: [{ busy }] } = await pool.query(
  `SELECT count(*)::int AS busy FROM riders WHERE id = ANY($1) AND status = 'busy'`, [riderIds]);

console.log({ winners: winners.map((w) => w.riderId), conflicts, other, orderRider: order?.rider_id, busyRiders: busy });
const pass = winners.length === 1 && order?.rider_id === winners[0].riderId && busy === 1;
console.log(pass ? 'PASS: exactly one rider got the order' : 'FAIL: the race got through');
await pool.end();
process.exit(pass ? 0 : 1);
