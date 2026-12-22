-- cube and earthdistance ship with PostgreSQL itself, so this works on any host, with or without PostGIS.
-- They go in public so that every schema can see them (the tests give each test file its own schema).
CREATE EXTENSION IF NOT EXISTS cube WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS earthdistance WITH SCHEMA public;

-- The latest position of each rider. Every ping overwrites the rider's one row, so the table stays
-- as small as the fleet however many pings arrive.
-- UNLOGGED skips the write-ahead log, which makes each write cheaper. After a database crash the
-- table comes back empty. That is acceptable: riders send a fresh position every 5 seconds.
CREATE UNLOGGED TABLE rider_locations (
  rider_id   uuid PRIMARY KEY REFERENCES riders (id) ON DELETE CASCADE,
  lat        double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  -- ll_to_earth(lat, lng): the point as x, y, z in metres from the earth's centre. The GiST index
  -- on it finds the riders nearest to a point without reading the whole table. It is a stored
  -- column rather than an index expression, so database maintenance never calls extension functions.
  position   cube NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX rider_locations_position_idx ON rider_locations USING gist (position);
