-- The delivery time the customer was given when they placed the order: the first ETA, fixed at
-- that moment. "Late" always means later than this, so it cannot drift as the ETA is recalculated.
ALTER TABLE orders ADD COLUMN promised_at timestamptz;
UPDATE orders SET promised_at = created_at + interval '35 minutes' WHERE promised_at IS NULL;
ALTER TABLE orders ALTER COLUMN promised_at SET NOT NULL;

-- Orders still in progress, oldest first, for the ops delay report.
CREATE INDEX orders_active_idx ON orders (created_at) WHERE status NOT IN ('DELIVERED', 'CANCELLED');
