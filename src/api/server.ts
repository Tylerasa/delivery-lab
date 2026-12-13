/**
 * HTTP API.
 *
 * Working:  GET /health, GET /restaurants/:id/menu (naive, no cache yet)
 * Yours:    every route marked TODO(you). They return 501 until you build them,
 *           so the rest of the system still runs.
 */
import Fastify, { type FastifyReply } from "fastify";
import { z } from "zod";
import { config } from "../lib/config.js";
import { pool, withTx } from "../lib/db.js";
import { createLogger } from "../lib/logger.js";
import { MenuItem } from "../lib/types.js";
import pg from "pg";
import opchcuid from "../lib/id.js";

const log = createLogger("api");
const app = Fastify({ logger: false });

// Keep the raw body as a string: you need the exact bytes to verify webhook signatures.
app.addContentTypeParser(
  "application/json",
  { parseAs: "string" },
  (req, body, done) => {
    try {
      (req as any).rawBody = body;
      done(null, body ? JSON.parse(body as string) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  },
);

const notYet = (reply: FastifyReply, milestone: string) =>
  reply.code(501).send({ error: `not implemented yet (${milestone})` });

app.get("/health", async () => ({ ok: true, instance: config.instanceId }));

// ---------------------------------------------------------------------------
// Milestone 1: payments
// ---------------------------------------------------------------------------

const CheckoutBody = z.object({
  customerId: z.number().int(),
  restaurantId: z.number().int(),
  items: z
    .array(
      z.object({
        menuItemId: z.number().int(),
        quantity: z.number().int().positive(),
      }),
    )
    .min(1),
  deliveryPoint: z.object({ lat: z.number(), lng: z.number() }),
});

/**
 * POST /checkout   header: Idempotency-Key
 * Response: { orderId, reference, checkoutUrl }
 *
 * TODO(you):
 *  1. Require an Idempotency-Key. Same key again -> return the original response.
 *  2. Price the order ON THE SERVER from menu_items (never trust a client amount).
 *     Reject unavailable or out-of-stock items.
 *  3. ONE transaction (withTx): insert orders (status 'pending_payment', expires_at
 *     ~15 min), order_items, and payments (status 'pending', reference = ulid(),
 *     amount in kobo).
 *  4. AFTER commit, call POST {PROVIDER_URL}/transaction/initialize with the reference.
 *     Never make that network call inside the transaction. Why?
 *  5. Save provider_txn_id and return the checkout URL.
 */

app.post("/checkout", async (req, reply) => {
  const parsed = CheckoutBody.safeParse(req.body);
  const idempotencyKey = req.headers["idempotency-key"];
  if (!parsed.success)
    return reply.code(400).send({ error: parsed.error.flatten() });
  if (!idempotencyKey) {
    return reply.code(400).send({ error: "Idempotency-Key required" });
  } else if (idempotencyKey) {
    const checkIdempotencyKey = await pool.query(
      `SELECT id from orders where idempotency_key = $1;`,
      [idempotencyKey],
    );
    if (checkIdempotencyKey.rows.length > 0)
      return reply
        .code(400)
        .send({
          error: "Idempotency-Key already exists",
          orderId: checkIdempotencyKey.rows[0].id,
          reference: checkIdempotencyKey.rows[0].reference,
        });
  }
  const itemPriceMap = new Map<number, number>();
  const menuItems = [...new Set(parsed.data.items.map((i) => i.menuItemId))];

  const res = await pool.query<MenuItem>(
    "SELECT * from menu_items where id = ANY($1) AND restaurant_id =  $2",
    [menuItems, parsed.data.restaurantId],
  );
  let total = 0;
  for (let i of res.rows) {
    let item = parsed.data.items.find((l) => l.menuItemId == i.id);
    if (!itemPriceMap.has(i.id)) {
      itemPriceMap.set(i.id, i.price_minor ?? 0);
    }
    const soldOut =
      !i.available || (i.stock !== null && i.stock < Number(item?.quantity));
    if (soldOut) {
      total = 0;

      return reply.code(400).send({ error: `${i.name} is not in stock` });
    }
    total = total + Number(item?.quantity) * Number(i.price_minor);
  }

  const expiryTime = new Date(new Date().getTime() + 15 * 60_000);

  const {reference} = await withTx((client) =>
    orderPaymentTxn(
      client,
      parsed.data,
      expiryTime,
      total,
      req.headers["idempotency-key"] as string,
      itemPriceMap,
    ),
  );

  const payRes = await fetch(`${config.providerUrl}/transaction/initialize`, {
    reference,
    amount: total
  })
  const { id, checkout_url } = await res.json();

  await pool.query(`
UPDATE payments SET provider_txn_id= $1 where reference = $2
    `, [id, reference])


  return reply.code(201).send({ success: true });
});

async function orderPaymentTxn(
  client: pg.PoolClient,
  data: z.infer<typeof CheckoutBody>,
  expiryTime: Date,
  total: number,
  idempotency_key: string,
  itemPriceMap,
) {
  const ref = opchcuid("ref", 7);
  const providerRef = opchcuid("pro", 7);
  const orderInsert = await client.query(
    `INSERT INTO orders (customer_id, restaurant_id, status, total_minor, delivery_point, idempotency_key, expires_at)
      VALUES($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, $7, $8) RETURNING id`,
    [
      data.customerId,
      data.restaurantId,
      "pending_payment",
      total,
      data.deliveryPoint.lng,
      data.deliveryPoint.lat,
      idempotency_key,
      expiryTime,
    ],
  );

  const orderId = orderInsert.rows[0].id;

  for (let d of data.items) {
    await client.query(
      `
        INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_minor)
        VALUES($1, $2, $3, $4)
      `,
      [orderId, d.menuItemId, d.quantity, itemPriceMap.get(d.menuItemId)],
    );
  }

  await client.query(
    `

    INSERT INTO payments (order_id, reference, provider_txn_id, amount_minor, currency)
    VALUES($1, $2, $3, $4, $5)
    `,
    [orderId, ref, providerRef, total, "NGN"],
  );
  return {orderId,ref}
}

/**
 * POST /webhooks/payments   header: x-signature
 *
 * TODO(you): keep this TINY.
 *  1. verifySignature((req as any).rawBody, req.headers['x-signature'], config.providerSecret)
 *     -> 401 if invalid.
 *  2. INSERT INTO payment_events (provider_event_id, reference, type, payload)
 *     ... ON CONFLICT (provider_event_id) DO NOTHING
 *  3. Return 200 only AFTER that insert commits. No business logic here.
 */
app.post("/webhooks/payments", async (_req, reply) => {
  return notYet(reply, "Milestone 1: webhook handler");
});

/**
 * POST /orders/:id/verify   (signal 2: the app calls this when the customer returns)
 *
 * TODO(you): look up the payment, call GET {PROVIDER_URL}/transaction/verify/:reference,
 * and if it succeeded, run the SAME handler the worker uses. Return the order status.
 */
app.post("/orders/:id/verify", async (_req, reply) => {
  return notYet(reply, "Milestone 1: verify on return");
});

// ---------------------------------------------------------------------------
// Milestone 3: dispatch
// ---------------------------------------------------------------------------

/**
 * POST /restaurants/:restaurantId/orders/:orderId/accept
 * The restaurant accepts a paid order and starts cooking.
 *
 * TODO(you): move the order 'paid' -> 'preparing' (conditionally!), then
 * dispatchQueue.add('dispatch', { orderId, attempt: 0, radiusKm: 3 },
 *   { delay: prepTime - typicalRiderEta, jobId: `dispatch:${orderId}` })
 * Why does a fixed jobId matter?
 */
app.post(
  "/restaurants/:restaurantId/orders/:orderId/accept",
  async (_req, reply) => {
    return notYet(reply, "Milestone 3: restaurant accepts");
  },
);

/**
 * POST /dispatch/offers/:orderId/accept   body: { riderId }
 * A rider taps "Accept". Several riders may call this at the same instant.
 *
 * TODO(you): ONE transaction, two conditional updates:
 *   - the order gets this rider only if it has no rider yet
 *   - the rider becomes 'busy' only if they are still 'available'
 * Both must affect exactly 1 row, otherwise roll back and return 409 'already taken'.
 * Prove it with: npm run race:accept -- <orderId>
 */
app.post("/dispatch/offers/:orderId/accept", async (_req, reply) => {
  return notYet(reply, "Milestone 3: atomic accept");
});

// ---------------------------------------------------------------------------
// Milestone 5: caching
// ---------------------------------------------------------------------------

/**
 * GET /restaurants/:id/menu  (working, but hits Postgres on every request)
 *
 * TODO(you, Milestone 5): measure it under load first (load/menu-stampede.js), then:
 *  - cache the menu in Redis (keys.menu) with a long TTL + jitter
 *  - keep availability separate (keys.menuUnavailable), merged on every read
 *  - single-flight concurrent misses so a stampede becomes 1 DB query per instance
 */
app.get<{ Params: { id: string } }>(
  "/restaurants/:id/menu",
  async (req, reply) => {
    const id = Number(req.params.id);
    const {
      rows: [restaurant],
    } = await pool.query(
      "SELECT id, name, is_open FROM restaurants WHERE id = $1",
      [id],
    );
    if (!restaurant)
      return reply.code(404).send({ error: "restaurant not found" });
    const { rows: items } = await pool.query(
      `SELECT id, name, price_minor, available AND (stock IS NULL OR stock > 0) AS available
     FROM menu_items WHERE restaurant_id = $1 ORDER BY id`,
      [id],
    );
    return { restaurant, items };
  },
);

/**
 * POST /restaurants/:restaurantId/menu/:itemId/availability   body: { available }
 * TODO(you, Milestone 5): update Postgres, then the Redis availability set, then push an
 * event so customers viewing the menu see the item grey out within seconds.
 */
app.post(
  "/restaurants/:restaurantId/menu/:itemId/availability",
  async (_req, reply) => {
    return notYet(reply, "Milestone 5: out of stock");
  },
);

await app.listen({ port: config.port, host: "0.0.0.0" });
log.info(`api listening on :${config.port}`);
