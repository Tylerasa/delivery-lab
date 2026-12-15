/**
 * Reconciliation job: the safety net for webhooks that never arrive.
 * Runs every 60 seconds.
 */
import { config } from '../lib/config.js';
import { pool, withTx } from '../lib/db.js';
import { createLogger } from '../lib/logger.js';
import { handlePaymentSucceeded } from './payment-worker.js';

const log = createLogger('recon');

/**
 * TODO(you):
 *  1. Find payments with status 'pending' created more than ~3 minutes ago
 *     (the payments_pending_idx index exists for exactly this query).
 *  2. For each, GET {PROVIDER_URL}/transaction/verify/:reference.
 *  3. 'success' -> inside withTx, call handlePaymentSucceeded() from payment-worker.ts.
 *     Same code path as webhooks. No manual status edits.
 *  4. Still pending past the order's expires_at -> expire the order (conditionally).
 *  5. Log how many you fixed. That number is your "webhooks we would have lost" metric.
 *
 * Test: set dropRate to 1.0 on the fake provider. Every paid order should still
 * become 'paid' within about a minute.
 */
async function reconcile(): Promise<void> {
  // 1. Pending payments older than ~3 minutes (uses payments_pending_idx).
  const { rows: pending } = await pool.query<{
    reference: string;
    order_id: number;
    expires_at: Date;
  }>(
    `SELECT p.reference, p.order_id, o.expires_at
       FROM payments p JOIN orders o ON o.id = p.order_id
      WHERE p.status = 'pending' AND p.created_at < now() - interval '3 minutes'`,
  );

  let fixed = 0;
  let expired = 0;
  for (const row of pending) {
    try {
      const res = await fetch(
        `${config.providerUrl}/transaction/verify/${row.reference}`,
        { signal: AbortSignal.timeout(3000) },
      );
      if (res.ok) {
        const v = (await res.json()) as {
          status: string;
          amount: number;
          currency: string;
          reference: string;
        };
        if (v.status === 'success') {
          // 3. Same code path as webhooks. No manual status edits.
          await withTx((client) =>
            handlePaymentSucceeded(client, {
              reference: v.reference,
              amount: v.amount,
              currency: v.currency,
            }),
          );
          fixed++;
          continue;
        }
      }
    } catch (err) {
      log.warn({ reference: row.reference, err: String(err) }, 'verify failed');
    }

    // 4. Still pending past the order's expiry -> expire it and return the stock.
    if (new Date(row.expires_at).getTime() < Date.now()) {
      const upd = await pool.query(
        `UPDATE orders SET status = 'expired', updated_at = now()
           WHERE id = $1 AND status = 'pending_payment'`,
        [row.order_id],
      );
      if (upd.rowCount === 1) {
        await pool.query(
          `UPDATE menu_items m SET stock = m.stock + oi.quantity, updated_at = now()
             FROM order_items oi
            WHERE oi.order_id = $1 AND oi.menu_item_id = m.id AND m.stock IS NOT NULL`,
          [row.order_id],
        );
        expired++;
      }
    }
  }

  // 5. This number is the "webhooks we would have lost" metric.
  if (fixed || expired) log.info({ fixed, expired }, 'recon pass');
}

export async function runRecon(signal: AbortSignal) {
  log.info('recon job started (every 60s)');
  while (!signal.aborted) {
    try {
      await reconcile();
    } catch (err) {
      log.error({ err: String(err) }, 'recon run failed');
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
}
