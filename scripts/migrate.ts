// Applies db/migrations/*.sql in order, once each. Tiny on purpose: read it.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pool } from '../src/lib/db.js';

const dir = join(import.meta.dirname, '..', 'db', 'migrations');

await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);

const applied = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

for (const file of files) {
  if (applied.has(file)) continue;
  const sql = await readFile(join(dir, file), 'utf8');
  console.log(`applying ${file}`);
  // Note: a migration using CREATE INDEX CONCURRENTLY can't run inside a
  // transaction. Put those in their own file and run them by hand (Milestone 6).
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

console.log('migrations up to date');
await pool.end();
