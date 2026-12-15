/**
 * Payment worker: turns stored webhook events into paid orders.
 *
 * The claim loop is done for you. Read it: FOR UPDATE SKIP LOCKED is how several
 * worker processes share one table without processing the same row twice.
 * Your job is handlePaymentSucceeded().
 */
import type pg from 'pg';
import { pool } from '../lib/db.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('payment-worker');

type PaymentEvent = {
  id: number;
  provider_event_id: string;
  reference: string;
  type: string;
  payload: { data: { reference: string; status: string; amount: number; currency: string } };
};

/**
 * The ONE function every success path goes through: webhook events, verify-on-return,
 * and the reconciliation job. Must be idempotent: calling it twice changes nothing.
 *
 * TODO(you), all inside the `client` transaction you're given:
 *  1. Load the payment by reference. Unknown reference -> log and return.
 *  2. Amount and currency must match what we stored at checkout. Mismatch ->
 *     status 'flagged', don't fulfil. (Test: POST /pay/:ref { "amount": 100 })
 *  3. UPDATE payments SET status = 'paid' WHERE reference = $1 AND status = 'pending'
 *  4. UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending_payment'
 *  5. ONLY if step 4 updated exactly 1 row: INSERT INTO outbox
 *     (topic 'order.paid', payload { orderId, restaurantId }).
 *     This is the answer to "why doesn't the restaurant get it twice?"
 */
export async function handlePaymentSucceeded(
  client: pg.PoolClient,
  data: { reference: string; amount: number; currency: string },
): Promise<void> {
  // 1. Load and lock the payment so two callers can't process it at once.
  const { rows } = await client.query<{
    order_id: number;
    amount_minor: number;
    currency: string;
    status: string;
  }>(
    `SELECT order_id, amount_minor, currency, status
       FROM payments WHERE reference = $1 FOR UPDATE`,
    [data.reference],
  );
  const payment = rows[0];
  if (!payment) {
    log.warn({ reference: data.reference }, 'unknown reference, ignoring');
    return;
  }

  // 2. The provider must have charged exactly what we asked for.
  if (
    Number(data.amount) !== Number(payment.amount_minor) ||
    data.currency !== payment.currency
  ) {
    await client.query(
      `UPDATE payments SET status = 'flagged', updated_at = now()
         WHERE reference = $1 AND status = 'pending'`,
      [data.reference],
    );
    log.error(
      { reference: data.reference, expected: payment.amount_minor, got: data.amount },
      'amount/currency mismatch, flagged (not fulfilled)',
    );
    return;
  }

  // 3. Mark the payment paid (only from pending -> idempotent).
  await client.query(
    `UPDATE payments SET status = 'paid', updated_at = now()
       WHERE reference = $1 AND status = 'pending'`,
    [data.reference],
  );

  // 4. Move the order to paid (only from pending_payment -> idempotent).
  const orderUpd = await client.query<{ restaurant_id: number }>(
    `UPDATE orders SET status = 'paid', updated_at = now()
       WHERE id = $1 AND status = 'pending_payment'
       RETURNING restaurant_id`,
    [payment.order_id],
  );

  // 5. Only on the real transition do we write the outbox row, exactly once.
  //    That's why the restaurant never gets the order twice.
  if (orderUpd.rowCount === 1) {
    await client.query(
      `INSERT INTO outbox (topic, payload) VALUES ('order.paid', $1)`,
      [
        JSON.stringify({
          orderId: payment.order_id,
          restaurantId: orderUpd.rows[0].restaurant_id,
        }),
      ],
    );
    log.info({ orderId: payment.order_id, reference: data.reference }, 'order paid');
  }
}

async function processEvent(client: pg.PoolClient, event: PaymentEvent) {
  if (event.type === 'charge.success') {
    await handlePaymentSucceeded(client, event.payload.data);
  }
  // charge.failed: mark the payment failed (conditionally). Optional.
}

/** Claim a batch of unprocessed events, process each, mark processed. */
async function tick(batchSize = 20): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<PaymentEvent>(
      `SELECT id, provider_event_id, reference, type, payload
       FROM payment_events
       WHERE processed_at IS NULL
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const event of rows) {
      await client.query('SAVEPOINT ev');
      try {
        await processEvent(client, event);
        await client.query('UPDATE payment_events SET processed_at = now() WHERE id = $1', [event.id]);
        await client.query('RELEASE SAVEPOINT ev');
      } catch (err) {
        // Leave it unprocessed; it will be retried on the next tick.
        await client.query('ROLLBACK TO SAVEPOINT ev');
        log.error({ eventId: event.id, err: String(err) }, 'event failed, will retry');
      }
    }
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function runPaymentWorker(signal: AbortSignal) {
  log.info('payment worker started');
  while (!signal.aborted) {
    try {
      const n = await tick();
      if (n === 0) await new Promise((r) => setTimeout(r, 500));
    } catch (err) {
      log.error({ err: String(err) }, 'tick failed');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
