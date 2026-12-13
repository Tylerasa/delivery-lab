# delivery-lab

A mini food-delivery backend for practising what senior backend interviews test: reliable payments, rider dispatch, real-time tracking, caching, third-party resilience and database scale.

The infrastructure, two fake services and the simulators already work. The interesting logic is yours: search for `TODO(you)`. Those routes return `501` until you build them, so everything else keeps running.

## Quick start

```bash
docker compose up --build        # Postgres+PostGIS, Redis, API, workers, 2 gateways, nginx, fakes
npm install                      # on your host, for the scripts and simulators
cp .env.example .env && export $(cat .env | xargs)
npm run seed                     # 200 restaurants, 5,000 riders, 1,000 customers in Lagos
curl localhost:3000/health
```

| Service | Where | What |
|---|---|---|
| `api` | :3000 | HTTP API (runs migrations on start) |
| `worker` | | payment worker, reconciliation job, outbox relay |
| `dispatch` | | BullMQ rider-assignment workers |
| `gateway-a`, `gateway-b` | via nginx :8080 | WebSocket gateways, no sticky sessions |
| `fake-provider` | :4000 | payments, webhooks, chaos |
| `fake-maps` | :4001 | road ETAs, latency, 429s, a bill |

Code lives in `src/`. Run `docker compose up --watch` (or press `w` in a running `docker compose up`) and edits are synced into the containers, restarting only the services that use the changed files. Without watch, the containers run the code baked into the image: `docker compose up --build` to pick up changes.

## The two fakes are the point

You can't learn failure handling without failures. Control them live:

```bash
npm run chaos -- provider '{"dropRate":0.2,"duplicateRate":0.1,"retries":0}'   # lose 20%, duplicate 10%
npm run chaos -- maps '{"extraLatencyMs":3500,"rps":20}'                      # Friday night
npm run chaos -- stats                                                        # counts + maps bill
npm run chaos -- reset
```

Tamper with an amount: `curl -XPOST localhost:4000/pay/<reference> -H 'content-type: application/json' -d '{"amount":100}'`

## Milestones

Do them in order. Each has a **done when** you can prove with a command. After each one, write a few lines in `NOTES.md`: what broke, what you measured, what fixed it. Those become your interview stories.

### 1. Payments that can't lose money
Files: `src/api/server.ts` (checkout, webhook, verify), `src/worker/payment-worker.ts`, `src/worker/recon.ts`

- [ ] `POST /checkout`: idempotency key, server-side pricing, one transaction, provider call after commit
- [ ] Webhook handler: verify signature, insert event, `200` only after commit
- [ ] `handlePaymentSucceeded()`: amount check, conditional updates, outbox row only if the order actually moved
- [ ] Reconciliation job
- [ ] Verify-on-return route

**Done when:** with `dropRate 0.2, duplicateRate 0.1, retries 0`, `npm run orders -- 100` ends with every paid order `paid`, and `npm run sim:restaurant` shows **0 duplicates**. Then set `dropRate 1.0`: everything still gets paid, via recon. Kill the worker mid-run (`docker compose kill worker`), restart it, lose nothing.

### 2. Live tracking across instances
File: `src/gateway/server.ts`

- [ ] Rider pings: `GEOADD`, heartbeat key, publish to the order channel
- [ ] Customer tracking: ownership check, snapshot, reference-counted subscriptions
- [ ] Clean up subscriptions on disconnect

**Done when:** `npm run sim:riders -- 2000` runs, and `npm run sim:watch -- <orderId>` in two terminals (likely on different gateways) both see the rider move. `redis-cli ZCARD riders:geo:lagos` matches the number online. Work out the writes per second and check it with `redis-cli INFO stats`.

### 3. Dispatch without double-booking
Files: `src/dispatch/index.ts`, accept routes in `src/api/server.ts`

- [ ] Restaurant accepts → delayed dispatch job (prep time minus rider ETA)
- [ ] `GEOSEARCH` → ETA ranking → offer the top 3 → timeout → widen + bonus → cap → ops alert
- [ ] Atomic accept: order and rider both conditional

**Done when:** `npm run race:accept -- <orderId>` prints **PASS**. Also prove one rider can't win two orders at once.

### 4. A third party can slow us, never stop us
File: `src/lib/maps-client.ts`

- [ ] 500ms timeout, circuit breaker (`npm i opossum`), fallback ETA, Retry-After, ETA cache by geohash cell
- [ ] Only fetch ETAs for the nearest ~10 riders, in one matrix call

**Done when:** with maps at `extraLatencyMs 3500` and then `errorRate 1.0`, dispatch keeps assigning riders. Compare the maps bill (`chaos -- stats`) before and after your cache. Work out throughput with Little's Law before and after the timeout.

### 5. Caching without selling sold-out food
Files: menu routes in `src/api/server.ts`

- [ ] Measure first: run `load/menu-stampede.js` against the naive menu route, write down p95 and DB connections
- [ ] Menu cache (long TTL + jitter), separate availability set, single-flight
- [ ] Out-of-stock: Postgres → Redis → live push; checkout re-checks with a conditional stock decrement

**Done when:** the stampede test causes about one DB query per API instance per expiry, and an item marked out of stock can't be ordered a second later.

### 6. Database at 200M rows (start with 5–20M)
- [ ] `npm run seed:orders -- 10000000`
- [ ] Build `GET /customers/:id/orders` with keyset pagination, then `EXPLAIN (ANALYZE, BUFFERS)` it
- [ ] Add the right index `CONCURRENTLY` (no index exists yet, on purpose)
- [ ] Expand/contract: add `delivery_zone_id` nullable → write it in code → batched backfill script → `CHECK ... NOT VALID` → `VALIDATE` → `SET NOT NULL`

**Done when:** `load/order-history.js` passes its p95 < 100ms threshold, and the backfill runs while `npm run orders` keeps succeeding.

### 7. Break it on purpose
- [ ] Plant a leak (an unbounded `Map` in the API), find it with three heap snapshots (`--inspect` + Chrome DevTools)
- [ ] Plant an RSS-only leak (retain Buffers) and notice heap snapshots look flat
- [ ] Ship a "bad deploy" behind a feature flag, run the incident: flag off, verify, reconcile, write a blameless postmortem in `NOTES.md`

## Rules for yourself
1. Write the `TODO(you)` parts yourself. Look things up, but don't paste in a finished solution.
2. Measure before and after every change. A number you saw beats a claim you read.
3. Every guarantee must be enforced by the database or a test, not by "the code is careful".
