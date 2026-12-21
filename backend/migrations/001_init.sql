-- One login per person. Restaurants and riders extend this row and share its id,
-- so the id in a JWT is also the restaurant id or rider id used in URLs.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (email = lower(email))
);

CREATE TABLE restaurants (
  id  uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180)
);

CREATE TABLE riders (
  id       uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10)
);

-- Money is stored in paise so that totals never go through floating point.
CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users (id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants (id),
  rider_id        uuid REFERENCES riders (id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  items           jsonb NOT NULL,
  total_paise     bigint NOT NULL CHECK (total_paise > 0),
  drop_lat        double precision NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng        double precision NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  drop_address    text,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  -- The rule that stops duplicate orders, even when two retries arrive together.
  UNIQUE (customer_id, idempotency_key),
  -- Safety net behind the state machine: no unpaid order can get past PLACED.
  CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'),
  CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);

CREATE INDEX orders_customer_idx   ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_idx      ON orders (rider_id, created_at DESC) WHERE rider_id IS NOT NULL;

-- Append-only history of what happened to an order, and who did it.
CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid REFERENCES users (id),
  actor_role  text NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX order_events_order_idx ON order_events (order_id, id);

-- The provider's event id is the primary key, so an event can only be applied once.
CREATE TABLE payment_events (
  id           text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  amount_paise bigint NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('PAID', 'ALREADY_PAID', 'REFUND_DUE')),
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_events_order_idx ON payment_events (order_id);
