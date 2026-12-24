-- Day 4: two orders on one ride, and surge-aware dispatch.

-- The order this offer shares a ride with, when the rider is already collecting one from the same restaurant.
ALTER TABLE offers ADD COLUMN batched_with uuid REFERENCES orders (id);
-- Whether the area was in surge when the offer was made: more orders waiting than free rider slots.
ALTER TABLE offers ADD COLUMN surge boolean NOT NULL DEFAULT false;

-- READY orders that already have a rider: candidates to share a ride.
CREATE INDEX orders_ready_assigned_idx ON orders (restaurant_id) WHERE status = 'READY' AND rider_id IS NOT NULL;
-- READY orders still waiting for a rider: the demand side of the surge measure.
CREATE INDEX orders_ready_waiting_idx ON orders (restaurant_id) WHERE status = 'READY' AND rider_id IS NULL;
