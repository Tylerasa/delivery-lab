// Milestone 6: bulk-insert historical (delivered) orders so slow queries become visible.
//   npm run seed:orders -- 5000000
// Inserts in chunks of 500k. 5M rows takes a few minutes; 20M takes a while.
import { pool } from '../src/lib/db.js';

const total = Number(process.argv[2] ?? 5_000_000);
const chunk = 500_000;

for (let done = 0; done < total; done += chunk) {
  const size = Math.min(chunk, total - done);
  const started = Date.now();
  await pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, status, total_minor, delivery_point, expires_at, created_at, updated_at)
     SELECT 1 + (random() * 999)::int,
            1 + (random() * 199)::int,
            'delivered',
            (2000 + (random() * 20000)::int) * 100,
            ST_SetSRID(ST_MakePoint(3.3792 + (random() - 0.5) * 0.2, 6.5244 + (random() - 0.5) * 0.2), 4326)::geography,
            t + interval '15 minutes', t, t
     FROM (SELECT now() - random() * interval '730 days' AS t FROM generate_series(1, $1)) s`,
    [size],
  );
  console.log(`inserted ${done + size}/${total} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

await pool.query('ANALYZE orders');
console.log(`done. Now try:
  EXPLAIN (ANALYZE, BUFFERS)
  SELECT id, status, total_minor, created_at FROM orders
  WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 20;`);
await pool.end();
