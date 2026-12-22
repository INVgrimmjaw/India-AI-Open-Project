// The evaluation's dispatch check: 100 riders and 300 orders in 2 minutes, with no double assignment.
// The worker uses the production settings: 8 loops, 250 ms poll, 30 second offers. Orders arrive far
// faster than in the evaluation (about 60 a second, against 2.5), to leave a margin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { metresNorth, nextPoint, startApp } from "./helpers.ts";

const RIDERS = 100;
const ORDERS = 300;
const { pool, call, dispatcher, createActors, readyOrder, offersOf, accept, riderLoads } = await startApp({
  dispatch: { workerEnabled: false, concurrency: 8, pollMs: 250, radiusM: 5000, offerTimeoutS: 30, retryS: 2 },
});

/** Runs `task` over `items`, `limit` at a time. */
async function inBatches<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]!);
      }
    }),
  );
  return results;
}

const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor((values.length * p) / 100))]!;

test(`${RIDERS} moving riders deliver ${ORDERS} orders with no double assignment`, async (t) => {
  const near = nextPoint();
  const actors = await createActors({ riders: RIDERS, restaurants: 10, customers: 50, rider_capacity: 2 }, near);
  const started = Date.now();
  dispatcher.start();

  // Riders move around within 3 km of the restaurants, take every offer, and deliver after a short ride.
  let done = false;
  const riders = actors.riders.map(async (rider) => {
    while (!done) {
      const point = metresNorth({ lat: near.lat, lng: near.lng + (Math.random() - 0.5) * 0.02 }, Math.random() * 3000);
      await call("POST", `/api/riders/${rider.id}/location`, rider.token, point);
      for (const offer of await offersOf(rider)) {
        if ((await accept(rider, offer.offer_id)).status !== 200) continue;
        await sleep(100 + Math.random() * 300);
        for (const status of ["PICKED_UP", "DELIVERED"]) {
          await call("POST", `/api/orders/${offer.order_id}/status`, rider.token, { status });
        }
      }
      await sleep(200);
    }
  });

  // Orders arrive while riders are already working, 20 at a time.
  const orders = await inBatches(Array.from({ length: ORDERS }, (_, index) => index), 20, (index) =>
    readyOrder(actors.customers[index % 50]!, actors.restaurants[index % 10]!),
  );
  const orderIds = orders.map((order) => order.id);
  const delivered = async () =>
    (await pool.query("SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND status = 'DELIVERED'", [orderIds]))
      .rows[0].n as number;
  while ((await delivered()) < ORDERS && Date.now() - started < 110_000) await sleep(250);
  done = true;
  await Promise.all(riders);
  await dispatcher.stop();
  const seconds = (Date.now() - started) / 1000;

  assert.equal(await delivered(), ORDERS, `only ${await delivered()} delivered in ${seconds} s`);
  assert.ok(seconds < 120, `took ${seconds} s`);
  const assignments = await pool.query(
    `SELECT order_id, count(*)::int AS n FROM order_events
     WHERE order_id = ANY($1) AND type = 'RIDER_ASSIGNED' GROUP BY order_id`,
    [orderIds],
  );
  assert.equal(assignments.rowCount, ORDERS);
  assert.ok(assignments.rows.every((row) => row.n === 1), "an order was assigned twice");
  const loads = await riderLoads(actors.riders.map((rider) => rider.id));
  assert.ok(loads.every((rider) => rider.load === 0 && rider.held === 0), "a rider's load did not return to 0");

  // How long a READY order waited for its first offer.
  const { rows } = await pool.query(
    `SELECT extract(epoch FROM min(e.created_at) FILTER (WHERE e.type = 'OFFER_SENT')
                            - min(e.created_at) FILTER (WHERE e.to_status = 'READY')) * 1000 AS ms
     FROM order_events e WHERE e.order_id = ANY($1) GROUP BY e.order_id`,
    [orderIds],
  );
  const waits = rows.map((row) => Number(row.ms));
  t.diagnostic(
    `${ORDERS} orders delivered in ${seconds.toFixed(1)} s. READY to first offer: ` +
      `median ${percentile(waits, 50).toFixed(0)} ms, p95 ${percentile(waits, 95).toFixed(0)} ms, ` +
      `max ${Math.max(...waits).toFixed(0)} ms`,
  );
});
