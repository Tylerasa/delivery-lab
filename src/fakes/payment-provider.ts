/**
 * FAKE PAYMENT PROVIDER (fully working, don't change unless you want new chaos).
 *
 * Behaves roughly like Paystack:
 *   POST /transaction/initialize      { reference, amount, currency } -> { id, checkout_url }
 *   POST /pay/:reference              simulate the customer paying (optional: { outcome, amount })
 *   GET  /transaction/verify/:reference
 *
 * Webhooks go to WEBHOOK_URL, signed with HMAC-SHA512 in `x-signature`.
 *
 * Chaos (change it live, no restart):
 *   POST /admin/chaos { dropRate, duplicateRate, minDelayMs, maxDelayMs, retries }
 *   e.g. 20% dropped, 10% duplicated, no retries:
 *   curl -XPOST localhost:4000/admin/chaos -H 'content-type: application/json' \
 *        -d '{"dropRate":0.2,"duplicateRate":0.1,"retries":0}'
 *
 * Tampering: POST /pay/:reference { "amount": 100 } pays a different amount than
 * was initialised. Your worker should refuse to fulfil that order.
 */
import Fastify from 'fastify';
import { ulid } from 'ulid';
import { config } from '../lib/config.js';
import { createLogger } from '../lib/logger.js';
import { sign } from '../lib/signature.js';

const log = createLogger('fake-provider');
const app = Fastify();

type Txn = { id: string; reference: string; amount: number; currency: string; status: 'pending' | 'success' | 'failed'; paidAmount?: number };
const txns = new Map<string, Txn>();

const chaos = { dropRate: 0, duplicateRate: 0, minDelayMs: 50, maxDelayMs: 500, retries: 3 };
const stats = { initialized: 0, paid: 0, webhooksSent: 0, webhooksDropped: 0, webhooksDuplicated: 0, webhookFailures: 0 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const delay = () => chaos.minDelayMs + Math.random() * (chaos.maxDelayMs - chaos.minDelayMs);

app.post<{ Body: { reference: string; amount: number; currency?: string } }>('/transaction/initialize', async (req, reply) => {
  const { reference, amount, currency = 'NGN' } = req.body ?? ({} as any);
  if (!reference || !Number.isInteger(amount)) return reply.code(400).send({ error: 'reference and integer amount required' });
  // Idempotent per reference, like a real provider
  let txn = txns.get(reference);
  if (!txn) {
    txn = { id: `txn_${ulid()}`, reference, amount, currency, status: 'pending' };
    txns.set(reference, txn);
    stats.initialized++;
  }
  return { id: txn.id, checkout_url: `${config.providerUrl}/pay/${reference}` };
});

app.post<{ Params: { reference: string }; Body: { outcome?: 'success' | 'failed'; amount?: number } }>('/pay/:reference', async (req, reply) => {
  const txn = txns.get(req.params.reference);
  if (!txn) return reply.code(404).send({ error: 'unknown reference' });
  if (txn.status !== 'pending') return { status: txn.status, note: 'already paid or failed' };
  const outcome = req.body?.outcome ?? 'success';
  txn.status = outcome;
  txn.paidAmount = req.body?.amount ?? txn.amount;
  stats.paid++;
  void deliverWebhook(txn); // async: the customer doesn't wait for our webhook
  return { status: txn.status, amount: txn.paidAmount };
});

app.get<{ Params: { reference: string } }>('/transaction/verify/:reference', async (req, reply) => {
  const txn = txns.get(req.params.reference);
  if (!txn) return reply.code(404).send({ error: 'unknown reference' });
  return { reference: txn.reference, id: txn.id, status: txn.status, amount: txn.paidAmount ?? txn.amount, currency: txn.currency };
});

app.post<{ Body: Partial<typeof chaos> }>('/admin/chaos', async (req) => {
  Object.assign(chaos, req.body ?? {});
  log.info({ chaos }, 'chaos updated');
  return chaos;
});
app.get('/admin/chaos', async () => chaos);
app.get('/admin/stats', async () => stats);

async function deliverWebhook(txn: Txn) {
  if (Math.random() < chaos.dropRate) {
    stats.webhooksDropped++;
    log.warn({ reference: txn.reference }, 'webhook dropped (chaos)');
    return;
  }
  const copies = Math.random() < chaos.duplicateRate ? 2 : 1;
  if (copies === 2) stats.webhooksDuplicated++;

  const event = {
    id: `evt_${txn.reference}_${txn.status}`, // same id for duplicates: that's how you dedupe
    event: txn.status === 'success' ? 'charge.success' : 'charge.failed',
    data: { reference: txn.reference, id: txn.id, status: txn.status, amount: txn.paidAmount ?? txn.amount, currency: txn.currency },
  };
  const body = JSON.stringify(event);

  for (let copy = 0; copy < copies; copy++) {
    await sleep(delay());
    for (let attempt = 0; attempt <= chaos.retries; attempt++) {
      try {
        const res = await fetch(config.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-signature': sign(body, config.providerSecret) },
          body,
        });
        stats.webhooksSent++;
        if (res.ok) break;
        stats.webhookFailures++;
        log.warn({ reference: txn.reference, status: res.status, attempt }, 'webhook got non-2xx');
      } catch (err) {
        stats.webhookFailures++;
        log.warn({ reference: txn.reference, attempt, err: String(err) }, 'webhook delivery failed');
      }
      if (attempt < chaos.retries) await sleep(1000 * 2 ** attempt); // 1s, 2s, 4s
    }
  }
}

await app.listen({ port: 4000, host: '0.0.0.0' });
log.info('fake payment provider on :4000');
