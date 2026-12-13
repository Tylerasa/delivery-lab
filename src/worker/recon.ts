/**
 * Reconciliation job: the safety net for webhooks that never arrive.
 * Runs every 60 seconds.
 */
import { createLogger } from '../lib/logger.js';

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
  // your code here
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
