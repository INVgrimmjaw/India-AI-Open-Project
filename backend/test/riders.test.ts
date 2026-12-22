import assert from "node:assert/strict";
import { test } from "node:test";
import { metresNorth, startApp } from "./helpers.ts";

const { pool, call, createActors } = await startApp();

const ping = (rider: { id: string; token: string }, point: object, riderId = rider.id) =>
  call("POST", `/api/riders/${riderId}/location`, rider.token, point);

test("a ping replaces the rider's position, so the table holds one row per rider", async () => {
  const { riders } = await createActors({ riders: 1 });
  const rider = riders[0]!;
  const first = await ping(rider, { lat: 12.9, lng: 77.6 });
  assert.equal(first.status, 200);
  assert.equal(first.body.rider_id, rider.id);
  await ping(rider, { lat: 12.91, lng: 77.61 });

  const { body } = await call("GET", `/api/riders/${rider.id}`, rider.token);
  assert.deepEqual(body.location, { lat: 12.91, lng: 77.61 });
  assert.equal(body.online, true);
  const rows = await pool.query("SELECT count(*)::int AS n FROM rider_locations WHERE rider_id = $1", [rider.id]);
  assert.equal(rows.rows[0].n, 1);
});

test("only the rider can report their own position", async () => {
  const { riders, customers } = await createActors({ riders: 2, customers: 1 });
  const [rider, other] = [riders[0]!, riders[1]!];
  assert.equal((await ping(other, { lat: 1, lng: 1 }, rider.id)).status, 403);
  assert.equal((await ping(customers[0]!, { lat: 1, lng: 1 }, rider.id)).status, 403);
  assert.equal((await call("POST", `/api/riders/${rider.id}/location`, undefined, { lat: 1, lng: 1 })).status, 401);
  assert.equal((await call("GET", `/api/riders/${rider.id}`, other.token)).status, 403);
});

test("impossible positions are refused", async () => {
  const rider = (await createActors({ riders: 1 })).riders[0]!;
  for (const point of [{ lat: 91, lng: 0 }, { lat: 0, lng: -181 }, { lat: "12.9", lng: 77 }, { lat: 12.9 }, {}]) {
    const response = await ping(rider, point);
    assert.equal(response.status, 400, JSON.stringify(point));
    assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }
});

test("a rider silent for 60 seconds is offline, and the next ping brings them back", async () => {
  const rider = (await createActors({ riders: 1 })).riders[0]!;
  await pool.query("UPDATE rider_locations SET updated_at = now() - interval '61 seconds' WHERE rider_id = $1", [
    rider.id,
  ]);
  assert.equal((await call("GET", `/api/riders/${rider.id}`, rider.token)).body.online, false);
  await ping(rider, { lat: 12.9, lng: 77.6 });
  assert.equal((await call("GET", `/api/riders/${rider.id}`, rider.token)).body.online, true);
});

test("the location index returns riders nearest first", async () => {
  const { riders } = await createActors({ riders: 3 });
  const centre = { lat: 20.5, lng: 78.9 };
  await Promise.all(riders.map((rider, index) => ping(rider, metresNorth(centre, [900, 100, 400][index]!))));

  const { rows } = await pool.query(
    `SELECT rider_id, round(earth_distance(position::earth, ll_to_earth($1, $2)))::int AS metres
     FROM rider_locations WHERE rider_id = ANY($3)
     ORDER BY position <-> ll_to_earth($1, $2)`,
    [centre.lat, centre.lng, riders.map((rider) => rider.id)],
  );
  assert.deepEqual(
    rows.map((row) => row.rider_id),
    [riders[1]!.id, riders[2]!.id, riders[0]!.id],
  );
  // ll_to_earth uses a sphere, so distances are within half a percent of the true value.
  assert.ok(Math.abs(rows[0].metres - 100) <= 1, String(rows[0].metres));
});
