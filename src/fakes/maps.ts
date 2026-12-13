/**
 * FAKE MAPS API (fully working).
 *
 *   POST /matrix { origins: Point[], destinations: Point[] } -> { durations: number[][] }  (seconds)
 *
 * Normally ~150ms. Chaos, live:
 *   POST /admin/chaos { extraLatencyMs, errorRate, rps }
 *   - extraLatencyMs: add this much to every call (try 3500 for the Friday-night scenario)
 *   - errorRate: share of calls that return 500
 *   - rps: requests per second before we return 429 with Retry-After (0 = unlimited)
 *
 *   GET /admin/stats -> calls, elements, 429s, and the bill (USD 0.005 per element)
 */
import Fastify from 'fastify';
import { createLogger } from '../lib/logger.js';
import { haversineKm, type Point } from '../lib/geo.js';

const log = createLogger('fake-maps');
const app = Fastify();

const chaos = { extraLatencyMs: 0, errorRate: 0, rps: 0 };
const stats = { calls: 0, elements: 0, rateLimited: 0, errors: 0, billUsd: 0 };
let windowStart = Date.now();
let windowCount = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Lagos-ish: ~18 km/h average, roads ~1.4x longer than a straight line, rush-hour multiplier. */
function etaSeconds(a: Point, b: Point): number {
  const hour = new Date().getUTCHours() + 1; // WAT
  const rush = (hour >= 7 && hour <= 10) || (hour >= 16 && hour <= 21) ? 1.6 : 1;
  const km = haversineKm(a, b) * 1.4;
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.round(((km / 18) * 3600 * rush * jitter) + 60);
}

app.post<{ Body: { origins: Point[]; destinations: Point[] } }>('/matrix', async (req, reply) => {
  stats.calls++;

  if (chaos.rps > 0) {
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; windowCount = 0; }
    if (++windowCount > chaos.rps) {
      stats.rateLimited++;
      return reply.code(429).header('retry-after', '1').send({ error: 'Too Many Requests' });
    }
  }

  await sleep(120 + Math.random() * 60 + chaos.extraLatencyMs);

  if (Math.random() < chaos.errorRate) {
    stats.errors++;
    return reply.code(500).send({ error: 'upstream exploded (chaos)' });
  }

  const { origins = [], destinations = [] } = req.body ?? ({} as any);
  const elements = origins.length * destinations.length;
  stats.elements += elements;
  stats.billUsd = Number((stats.elements * 0.005).toFixed(3));

  return { durations: origins.map((o) => destinations.map((d) => etaSeconds(o, d))) };
});

app.post<{ Body: Partial<typeof chaos> }>('/admin/chaos', async (req) => {
  Object.assign(chaos, req.body ?? {});
  log.info({ chaos }, 'chaos updated');
  return chaos;
});
app.get('/admin/chaos', async () => chaos);
app.get('/admin/stats', async () => stats);

await app.listen({ port: 4001, host: '0.0.0.0' });
log.info('fake maps API on :4001');
