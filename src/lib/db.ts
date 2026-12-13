import pg from 'pg';
import { config } from './config.js';

// BIGINT columns come back as strings by default. Parse them as numbers
// (safe here: our ids and kobo amounts stay far below 2^53).
pg.types.setTypeParser(20, (v) => Number(v));

/**
 * One pool per process. `max` is deliberately small: watch what happens to
 * checkout latency under load when every connection is busy (Question 1 from
 * the interview prep: query time flat, request time climbing).
 */
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

/** Run `fn` inside BEGIN/COMMIT, rolling back on any error. */
export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
