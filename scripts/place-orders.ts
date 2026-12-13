// Places N orders end to end: checkout -> customer pays at the fake provider.
// Then waits and prints how many orders reached each status.
//   npm run orders -- 50
// Pair it with `npm run chaos -- provider '{"dropRate":0.2,"duplicateRate":0.1}'`
// and `npm run sim:restaurant` to prove "every paid order, exactly once".
import { ulid } from 'ulid';
import { config, LAGOS } from '../src/lib/config.js';
import { pool } from '../src/lib/db.js';
import { randomPointNear } from '../src/lib/geo.js';

const n = Number(process.argv[2] ?? 20);
const concurrency = 5;
const result = { placed: 0, paid: 0, failed: 0 };

async function placeOne() {
  const restaurantId = 1 + Math.floor(Math.random() * 200);
  const menu = (await (await fetch(`${config.apiUrl}/restaurants/${restaurantId}/menu`)).json()) as {
    items: { id: number; available: boolean }[];
  };
  const items = menu.items
    .filter((i) => i.available)
    .sort(() => Math.random() - 0.5)
    .slice(0, 1 + Math.floor(Math.random() * 3))
    .map((i) => ({ menuItemId: i.id, quantity: 1 }));
  if (items.length === 0) return;

  const res = await fetch(`${config.apiUrl}/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': ulid() },
    body: JSON.stringify({
      customerId: 1 + Math.floor(Math.random() * 1000),
      restaurantId,
      items,
      deliveryPoint: randomPointNear(LAGOS, 10),
    }),
  });
  if (res.status === 501) throw new Error('checkout returns 501: build POST /checkout first (Milestone 1)');
  if (!res.ok) { result.failed++; console.log('checkout failed', res.status, await res.text()); return; }

  const { reference } = (await res.json()) as { reference: string };
  result.placed++;
  // Build the pay URL ourselves: the provider's checkout_url uses Docker's hostname.
  const pay = await fetch(`${config.providerUrl}/pay/${reference}`, { method: 'POST' });
  if (pay.ok) result.paid++;
}

const queue = Array.from({ length: n }, (_, i) => i);
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.shift() !== undefined) await placeOne();
  }),
);

console.log(`placed=${result.placed} paid at provider=${result.paid} checkout failures=${result.failed}`);
console.log('waiting 15s for webhooks, workers and recon...');
await new Promise((r) => setTimeout(r, 15_000));

const { rows } = await pool.query(
  `SELECT status, count(*)::int AS n FROM orders
   WHERE created_at > now() - interval '10 minutes' AND idempotency_key IS NOT NULL
   GROUP BY status ORDER BY status`,
);
console.table(rows);
console.log('Every order paid at the provider should end up "paid" (recon may need up to a minute).');
await pool.end();
