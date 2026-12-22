-- How many orders a rider holds or has been offered. Every change to it is a conditional update in
-- the same transaction as the offer or assignment it counts, and this CHECK makes it impossible
-- for a rider to hold more than their capacity, whatever the application does.
ALTER TABLE riders ADD COLUMN load integer NOT NULL DEFAULT 0;
ALTER TABLE riders ADD CONSTRAINT riders_load_within_capacity CHECK (load BETWEEN 0 AND capacity);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
  distance_m   integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);

-- One open offer per order: two riders can never hold the same order at the same time.
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
-- One accepted offer per order, a second guard behind orders.rider_id.
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_order_rider_idx ON offers (order_id, rider_id);

-- The dispatch queue: one row per READY order that still needs a rider. The row is written in the
-- same transaction that makes the order READY, so no order can be READY without a job.
CREATE TABLE dispatch_jobs (
  order_id     uuid PRIMARY KEY REFERENCES orders (id) ON DELETE CASCADE,
  run_at       timestamptz NOT NULL DEFAULT now(),
  last_outcome text,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX dispatch_jobs_run_at_idx ON dispatch_jobs (run_at);

-- Facts behind a history entry, such as which rider was offered the order and how far away they were.
ALTER TABLE order_events ADD COLUMN details jsonb;
