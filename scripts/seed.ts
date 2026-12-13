// Seeds Lagos: 200 restaurants (15 dishes each), 5,000 riders, 1,000 customers.
// Safe to rerun: it does nothing if restaurants already exist.
import { pool } from '../src/lib/db.js';

const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM restaurants');
if (n > 0) {
  console.log(`already seeded (${n} restaurants)`);
  await pool.end();
  process.exit(0);
}

console.log('seeding...');
await pool.query(`
  INSERT INTO restaurants (name, location, avg_prep_minutes)
  SELECT 'Restaurant ' || g,
         ST_SetSRID(ST_MakePoint(3.3792 + (random() - 0.5) * 0.2, 6.5244 + (random() - 0.5) * 0.2), 4326)::geography,
         10 + (random() * 20)::int
  FROM generate_series(1, 200) g`);

await pool.query(`
  INSERT INTO menu_items (restaurant_id, name, price_minor, stock)
  SELECT r.id, 'Dish ' || g,
         (1500 + (random() * 6500)::int) * 100,                      -- NGN 1,500-8,000 in kobo
         CASE WHEN random() < 0.2 THEN (random() * 20)::int END      -- 20% have limited stock
  FROM restaurants r CROSS JOIN generate_series(1, 15) g`);

await pool.query(`
  INSERT INTO riders (name, rating, acceptance_rate)
  SELECT 'Rider ' || g, round((3.5 + random() * 1.5)::numeric, 1), round((0.6 + random() * 0.4)::numeric, 2)
  FROM generate_series(1, 5000) g`);

await pool.query(`INSERT INTO customers (name) SELECT 'Customer ' || g FROM generate_series(1, 1000) g`);

console.log('seeded: 200 restaurants, 3,000 menu items, 5,000 riders, 1,000 customers');
await pool.end();
