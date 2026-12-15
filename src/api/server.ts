/**
 * HTTP API.
 *
 * Working:  GET /health, GET /restaurants/:id/menu (naive, no cache yet)
 * Built:    Milestone 1 (checkout, webhook, verify) and Milestone 3 (restaurant
 *           accept, atomic rider accept).
 * Yours:    Milestone 5 (caching, availability) still return 501.
 */
import Fastify, { type FastifyReply } from "fastify";
import { z } from "zod";
import { ulid } from "ulid";
import { config } from "../lib/config.js";
import { pool, withTx } from "../lib/db.js";
import { createLogger } from "../lib/logger.js";
import { verifySignature } from "../lib/signature.js";
import { dispatchQueue } from "../lib/queues.js";
import { handlePaymentSucceeded } from "../worker/payment-worker.js";
import { MenuItem } from "../lib/types.js";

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

/** Thrown inside the checkout transaction when a line can't be reserved. */
class SoldOut extends Error {
  constructor(public menuItemId: number) {
    super(`item ${menuItemId} is not available`);
  }
}

/**
 * Call the provider AFTER the transaction has committed, save the txn id, and
 * return the checkout URL. Shared by new orders and idempotent retries, so a
 * retry gets the same answer. The provider is idempotent per reference, so
 * calling it again on a retry is safe.
 */
async function respondCheckout(
  reply: FastifyReply,
  orderId: number,
  reference: string,
) {
  const { rows } = await pool.query(
    `SELECT amount_minor, currency FROM payments WHERE reference = $1`,
    [reference],
  );
  const { amount_minor, currency } = rows[0];
  try {
    const res = await fetch(`${config.providerUrl}/transaction/initialize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference,
        amount: Number(amount_minor),
        currency,
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`provider returned ${res.status}`);
    const { id, checkout_url } = (await res.json()) as {
      id: string;
      checkout_url: string;
    };
    // Save the provider id only if we don't have it yet (keeps retries clean).
    await pool.query(
      `UPDATE payments SET provider_txn_id = $1, updated_at = now()
         WHERE reference = $2 AND provider_txn_id IS NULL`,
      [id, reference],
    );
    return reply.code(201).send({ orderId, reference, checkoutUrl: checkout_url });
  } catch (err) {
    // The order is already committed and kept. The customer can retry with the
    // same Idempotency-Key, and reconciliation will chase it if they don't.
    log.error({ reference, err: String(err) }, "provider initialize failed");
    return reply
      .code(502)
      .send({ orderId, reference, error: "payment init failed, retry" });
  }
}

/**
 * POST /checkout   header: Idempotency-Key
 * Response: { orderId, reference, checkoutUrl }
 */
app.post("/checkout", async (req, reply) => {
  const parsed = CheckoutBody.safeParse(req.body);
  if (!parsed.success)
    return reply.code(400).send({ error: parsed.error.flatten() });
  const idempotencyKey = req.headers["idempotency-key"] as string | undefined;
  if (!idempotencyKey)
    return reply.code(400).send({ error: "Idempotency-Key required" });
  const data = parsed.data;

  // 1. Same key again -> return the original response, don't create a second order.
  const existing = await pool.query(
    `SELECT o.id AS order_id, p.reference
       FROM orders o JOIN payments p ON p.order_id = o.id
      WHERE o.idempotency_key = $1`,
    [idempotencyKey],
  );
  if (existing.rows.length > 0)
    return respondCheckout(reply, existing.rows[0].order_id, existing.rows[0].reference);

  // 2. Price on the server. Merge duplicate lines, and demand every item exists
  //    and belongs to this restaurant.
  const qtyById = new Map<number, number>();
  for (const it of data.items)
    qtyById.set(it.menuItemId, (qtyById.get(it.menuItemId) ?? 0) + it.quantity);
  const ids = [...qtyById.keys()];

  const { rows: menu } = await pool.query<MenuItem>(
    `SELECT id, name, price_minor, stock, available
       FROM menu_items WHERE id = ANY($1) AND restaurant_id = $2`,
    [ids, data.restaurantId],
  );
  if (menu.length !== ids.length)
    return reply.code(400).send({ error: "unknown item or wrong restaurant" });

  const priceById = new Map<number, number>();
  let total = 0;
  for (const m of menu) {
    const qty = qtyById.get(m.id)!;
    const soldOut = !m.available || (m.stock !== null && m.stock < qty);
    if (soldOut) return reply.code(409).send({ error: `${m.name} is not available` });
    priceById.set(m.id, Number(m.price_minor));
    total += qty * Number(m.price_minor);
  }

  const expiresAt = new Date(Date.now() + 15 * 60_000);
  const reference = ulid();

  // 3. One transaction: reserve stock conditionally, create order + items + payment.
  let orderId: number;
  try {
    orderId = await withTx(async (client) => {
      for (const [menuItemId, qty] of qtyById) {
        const upd = await client.query(
          `UPDATE menu_items SET stock = stock - $2, updated_at = now()
             WHERE id = $1 AND (stock IS NULL OR stock >= $2)`,
          [menuItemId, qty],
        );
        if (upd.rowCount !== 1) throw new SoldOut(menuItemId);
      }
      const ins = await client.query(
        `INSERT INTO orders
           (customer_id, restaurant_id, status, total_minor, delivery_point, idempotency_key, expires_at)
         VALUES ($1, $2, 'pending_payment', $3,
                 ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6, $7)
         RETURNING id`,
        [
          data.customerId,
          data.restaurantId,
          total,
          data.deliveryPoint.lng,
          data.deliveryPoint.lat,
          idempotencyKey,
          expiresAt,
        ],
      );
      const newOrderId = ins.rows[0].id as number;
      for (const [menuItemId, qty] of qtyById) {
        await client.query(
          `INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_minor)
           VALUES ($1, $2, $3, $4)`,
          [newOrderId, menuItemId, qty, priceById.get(menuItemId)],
        );
      }
      await client.query(
        `INSERT INTO payments (order_id, reference, amount_minor, currency, status)
         VALUES ($1, $2, $3, 'NGN', 'pending')`,
        [newOrderId, reference, total],
      );
      return newOrderId;
    });
  } catch (err) {
    if (err instanceof SoldOut)
      return reply.code(409).send({ error: err.message });
    // Two requests raced on the same Idempotency-Key: the unique constraint
    // settles it. Return the winner's order (our stock decrement rolled back).
    if ((err as { code?: string }).code === "23505") {
      const winner = await pool.query(
        `SELECT o.id AS order_id, p.reference
           FROM orders o JOIN payments p ON p.order_id = o.id
          WHERE o.idempotency_key = $1`,
        [idempotencyKey],
      );
      if (winner.rows.length > 0)
        return respondCheckout(reply, winner.rows[0].order_id, winner.rows[0].reference);
    }
    throw err;
  }

  // 4. Provider call happens AFTER the commit.
  return respondCheckout(reply, orderId, reference);
});

/**
 * POST /webhooks/payments   header: x-signature
 * Tiny on purpose: verify, store the raw event idempotently, 200. No business logic.
 */
app.post("/webhooks/payments", async (req, reply) => {
  const raw = (req as any).rawBody as string;
  if (
    !verifySignature(
      raw,
      req.headers["x-signature"] as string | undefined,
      config.providerSecret,
    )
  )
    return reply.code(401).send({ error: "bad signature" });

  const event = JSON.parse(raw) as {
    id: string;
    event: string;
    data: { reference: string };
  };
  await pool.query(
    `INSERT INTO payment_events (provider_event_id, reference, type, payload)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider_event_id) DO NOTHING`,
    [event.id, event.data.reference, event.event, JSON.stringify(event)],
  );
  // 200 only after the insert has committed.
  return reply.code(200).send({ received: true });
});

/**
 * POST /orders/:id/verify   (signal 2: the app calls this when the customer returns)
 * Asks the provider directly, then runs the same handler the worker uses.
 */
app.post<{ Params: { id: string } }>(
  "/orders/:id/verify",
  async (req, reply) => {
    const orderId = Number(req.params.id);
    const { rows } = await pool.query(
      `SELECT reference FROM payments WHERE order_id = $1`,
      [orderId],
    );
    if (rows.length === 0)
      return reply.code(404).send({ error: "order not found" });
    const reference = rows[0].reference as string;

    const res = await fetch(
      `${config.providerUrl}/transaction/verify/${reference}`,
      { signal: AbortSignal.timeout(3000) },
    ).catch(() => undefined);
    if (res?.ok) {
      const v = (await res.json()) as {
        status: string;
        amount: number;
        currency: string;
        reference: string;
      };
      if (v.status === "success")
        await withTx((client) =>
          handlePaymentSucceeded(client, {
            reference: v.reference,
            amount: v.amount,
            currency: v.currency,
          }),
        );
    }
    const {
      rows: [order],
    } = await pool.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    return reply.send({ orderId, status: order?.status });
  },
);

// ---------------------------------------------------------------------------
// Milestone 3: dispatch
// ---------------------------------------------------------------------------

/**
 * POST /restaurants/:restaurantId/orders/:orderId/accept
 * The restaurant accepts a paid order and starts cooking, which schedules dispatch
 * ~one prep-time ahead so a rider is lined up as the food is ready.
 *
 * The fixed jobId means a retried/duplicate accept doesn't double-schedule dispatch.
 */
app.post<{ Params: { restaurantId: string; orderId: string } }>(
  "/restaurants/:restaurantId/orders/:orderId/accept",
  async (req, reply) => {
    const orderId = Number(req.params.orderId);
    const upd = await pool.query(
      `UPDATE orders SET status = 'preparing', updated_at = now()
         WHERE id = $1 AND status = 'paid' RETURNING restaurant_id`,
      [orderId],
    );
    if (upd.rowCount !== 1)
      return reply.code(409).send({ error: "order is not in the paid state" });

    const {
      rows: [r],
    } = await pool.query(
      `SELECT avg_prep_minutes FROM restaurants WHERE id = $1`,
      [upd.rows[0].restaurant_id],
    );
    const prepMs = Number(r.avg_prep_minutes) * 60_000;
    const typicalRiderEtaMs = 5 * 60_000;
    const delay = Math.max(0, prepMs - typicalRiderEtaMs);

    await dispatchQueue.add(
      "dispatch",
      { orderId, attempt: 0, radiusKm: 3 },
      { delay, jobId: `dispatch-${orderId}` },
    );
    return reply.send({ orderId, status: "preparing", dispatchInMs: delay });
  },
);

/**
 * POST /dispatch/offers/:orderId/accept   body: { riderId }
 * Several riders may call this at the same instant. One transaction, two
 * conditional updates; both must affect exactly one row or we roll back and 409.
 */
const AcceptBody = z.object({ riderId: z.number().int() });

app.post<{ Params: { orderId: string } }>(
  "/dispatch/offers/:orderId/accept",
  async (req, reply) => {
    const parsed = AcceptBody.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: parsed.error.flatten() });
    const orderId = Number(req.params.orderId);
    const { riderId } = parsed.data;

    const won = await withTx(async (client) => {
      // The order gets this rider only if it has none yet.
      const o = await client.query(
        `UPDATE orders SET rider_id = $1, updated_at = now()
           WHERE id = $2 AND rider_id IS NULL AND status IN ('preparing', 'ready')`,
        [riderId, orderId],
      );
      if (o.rowCount !== 1) return false;
      // The rider becomes busy only if still available.
      const r = await client.query(
        `UPDATE riders SET status = 'busy' WHERE id = $1 AND status = 'available'`,
        [riderId],
      );
      if (r.rowCount !== 1) throw new Error("rider-unavailable"); // roll back the order claim
      return true;
    }).catch((e: unknown) => {
      if (e instanceof Error && e.message === "rider-unavailable") return false;
      throw e;
    });

    if (!won) return reply.code(409).send({ error: "already taken" });
    return reply.send({ orderId, riderId, status: "assigned" });
  },
);

// ---------------------------------------------------------------------------
// Milestone 5: caching
// ---------------------------------------------------------------------------

/**
 * GET /restaurants/:id/menu  (working, but hits Postgres on every request)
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
