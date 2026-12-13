CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE restaurants (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  location         GEOGRAPHY(Point, 4326) NOT NULL,
  avg_prep_minutes INT NOT NULL DEFAULT 15,
  is_open          BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE menu_items (
  id            BIGSERIAL PRIMARY KEY,
  restaurant_id BIGINT NOT NULL REFERENCES restaurants(id),
  name          TEXT NOT NULL,
  price_minor   BIGINT NOT NULL CHECK (price_minor >= 0),  -- kobo, never floats
  stock         INT CHECK (stock >= 0),                    -- NULL = unlimited
  available     BOOLEAN NOT NULL DEFAULT true,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX menu_items_restaurant_idx ON menu_items (restaurant_id);

CREATE TABLE customers (
  id         BIGSERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE riders (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  rating           NUMERIC(2,1) NOT NULL DEFAULT 4.5,
  acceptance_rate  NUMERIC(3,2) NOT NULL DEFAULT 0.90,
  status           TEXT NOT NULL DEFAULT 'offline'
                   CHECK (status IN ('offline', 'available', 'busy')),
  last_delivery_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id              BIGSERIAL PRIMARY KEY,
  customer_id     BIGINT NOT NULL REFERENCES customers(id),
  restaurant_id   BIGINT NOT NULL REFERENCES restaurants(id),
  rider_id        BIGINT REFERENCES riders(id),
  status          TEXT NOT NULL CHECK (status IN (
                    'pending_payment', 'paid', 'preparing', 'ready',
                    'picked_up', 'delivered', 'expired', 'cancelled')),
  total_minor     BIGINT NOT NULL,
  currency        TEXT NOT NULL DEFAULT 'NGN',
  delivery_point  GEOGRAPHY(Point, 4326) NOT NULL,
  idempotency_key TEXT UNIQUE,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Milestone 6: there is deliberately NO index for "my past orders"
-- (customer_id, created_at). Seed millions of orders, EXPLAIN the history query,
-- and add the right index yourself, CONCURRENTLY.

CREATE TABLE order_items (
  order_id         BIGINT NOT NULL REFERENCES orders(id),
  menu_item_id     BIGINT NOT NULL REFERENCES menu_items(id),
  quantity         INT NOT NULL CHECK (quantity > 0),
  unit_price_minor BIGINT NOT NULL,
  PRIMARY KEY (order_id, menu_item_id)
);

CREATE TABLE payments (
  id              BIGSERIAL PRIMARY KEY,
  order_id        BIGINT NOT NULL UNIQUE REFERENCES orders(id),
  reference       TEXT NOT NULL UNIQUE,   -- ours, generated before the customer pays
  provider_txn_id TEXT,
  amount_minor    BIGINT NOT NULL,
  currency        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'paid', 'failed', 'refunded', 'flagged')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payments_pending_idx ON payments (created_at) WHERE status = 'pending';

-- Raw webhook events. The unique provider_event_id is what makes duplicates harmless.
CREATE TABLE payment_events (
  id                BIGSERIAL PRIMARY KEY,
  provider_event_id TEXT NOT NULL UNIQUE,
  reference         TEXT NOT NULL,
  type              TEXT NOT NULL,
  payload           JSONB NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at      TIMESTAMPTZ
);
CREATE INDEX payment_events_unprocessed_idx ON payment_events (id) WHERE processed_at IS NULL;

-- Transactional outbox: written in the same transaction as the state change.
CREATE TABLE outbox (
  id           BIGSERIAL PRIMARY KEY,
  topic        TEXT NOT NULL,
  payload      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
