import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { metresNorth, nextPoint, startApp } from "./helpers.ts";

const { pool, call, dispatcher, createActors, createAdmin, readyOrder, offersOf, accept, riderLoads } =
  await startApp();

interface Actor {
  id: string;
  token: string;
}

const ping = (rider: Actor, point: { lat: number; lng: number }) =>
  call("POST", `/api/riders/${rider.id}/location`, rider.token, point);
const decline = (rider: Actor, offerId: string) =>
  call("POST", `/api/riders/${rider.id}/offers/${offerId}/decline`, rider.token);
const historyOf = async (orderId: string) => {
  const { rows } = await pool.query("SELECT type FROM order_events WHERE order_id = $1 ORDER BY id", [orderId]);
  return rows.map((row) => row.type as string);
};
const riderOf = async (orderId: string) =>
  (await pool.query("SELECT rider_id FROM orders WHERE id = $1", [orderId])).rows[0].rider_id;
/**
 * Acts as if the offer's 30 seconds have passed: its deadline moves into the past, and so does the
 * job's next run, which the worker set to that deadline.
 */
const expireOffers = async (orderId: string) => {
  await pool.query(
    "UPDATE offers SET expires_at = now() - interval '1 second' WHERE order_id = $1 AND status = 'PENDING'",
    [orderId],
  );
  await pool.query("UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1", [orderId]);
};
const assertLoadsMatch = async (riders: Actor[]) => {
  for (const rider of await riderLoads(riders.map((r) => r.id))) {
    assert.equal(rider.load, rider.held, `rider ${rider.id} load`);
    assert.ok(rider.load <= rider.capacity, `rider ${rider.id} over capacity`);
  }
};

/** A restaurant and customer at a fresh spot, with riders the given distances north of the restaurant. */
async function setup(distances: number[], riderCapacity = 2) {
  const near = nextPoint();
  const actors = await createActors(
    { riders: distances.length, restaurants: 1, customers: 1, rider_capacity: riderCapacity },
    near,
  );
  await Promise.all(actors.riders.map((rider, index) => ping(rider, metresNorth(near, distances[index]!))));
  return { riders: actors.riders, restaurant: actors.restaurants[0]!, customer: actors.customers[0]! };
}

test("READY queues the order, and the worker offers it to the nearest free rider", async () => {
  const { riders, restaurant, customer } = await setup([1200, 300, 8000]);
  const order = await readyOrder(customer, restaurant);

  // The job was written with the status change. Nothing is offered until the worker runs.
  assert.equal((await pool.query("SELECT 1 FROM dispatch_jobs WHERE order_id = $1", [order.id])).rowCount, 1);
  assert.deepEqual(await offersOf(riders[1]!), []);

  await dispatcher.drain();
  const [offer, ...others] = await offersOf(riders[1]!);
  assert.equal(others.length, 0);
  assert.equal(offer!.order_id, order.id);
  assert.ok(Math.abs(offer!.distance_m - 300) <= 2, String(offer!.distance_m));
  assert.deepEqual(await offersOf(riders[0]!), []);
});

test("an offer that runs out moves to the next rider, and riders outside the radius never get it", async () => {
  const { riders, restaurant, customer } = await setup([1200, 300, 8000]);
  const order = await readyOrder(customer, restaurant);
  await dispatcher.drain();

  await expireOffers(order.id);
  await dispatcher.drain();
  assert.equal((await offersOf(riders[0]!))[0]?.order_id, order.id);

  await expireOffers(order.id);
  await dispatcher.drain();
  assert.deepEqual(await offersOf(riders[2]!), [], "8 km is outside the 5 km radius");

  // Retrying while nobody is free does not add a history entry each time.
  await pool.query("UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1", [order.id]);
  await dispatcher.drain();
  assert.deepEqual((await historyOf(order.id)).slice(-5), [
    "OFFER_SENT",
    "OFFER_EXPIRED",
    "OFFER_SENT",
    "OFFER_EXPIRED",
    "NO_RIDER_NEARBY",
  ]);
  await assertLoadsMatch(riders);
});

test("offline riders and riders at capacity are skipped", async () => {
  const { riders, restaurant, customer } = await setup([100, 200, 900], 1);
  await pool.query("UPDATE rider_locations SET updated_at = now() - interval '61 seconds' WHERE rider_id = $1", [
    riders[0]!.id,
  ]);

  const first = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(riders[1]!);
  assert.equal(offer?.order_id, first.id, "the nearest rider is offline, so the next one gets it");
  assert.equal((await accept(riders[1]!, offer!.offer_id)).status, 200);

  const second = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  assert.deepEqual(await offersOf(riders[1]!), [], "capacity 1, already carrying one");
  assert.equal((await offersOf(riders[2]!))[0]?.order_id, second.id);
  await assertLoadsMatch(riders);
});

test("a rider who accepts after the timeout gets 409, and the order moves on at once", async () => {
  const { riders, restaurant, customer } = await setup([100, 500]);
  const order = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(riders[0]!);
  await expireOffers(order.id);

  const late = await accept(riders[0]!, offer!.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, "OFFER_EXPIRED");
  assert.equal(await riderOf(order.id), null);
  // The late accept closed the offer and freed the rider's slot in the same transaction.
  assert.deepEqual((await riderLoads([riders[0]!.id]))[0]!.load, 0);

  await dispatcher.drain();
  assert.equal((await offersOf(riders[1]!))[0]?.order_id, order.id);
  assert.equal((await accept(riders[0]!, offer!.offer_id)).status, 409, "trying again does not help");
  await assertLoadsMatch(riders);
});

test("when an accept races the worker, the offer's deadline decides", async () => {
  // Still open: the accept wins, and the worker finds the order already assigned.
  const open = await setup([100, 500]);
  const first = await readyOrder(open.customer, open.restaurant);
  await dispatcher.drain();
  const [openOffer] = await offersOf(open.riders[0]!);
  await pool.query("UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1", [first.id]);
  const [won] = await Promise.all([accept(open.riders[0]!, openOffer!.offer_id), dispatcher.drain()]);
  assert.equal(won.status, 200);
  assert.equal(await riderOf(first.id), open.riders[0]!.id);
  assert.deepEqual(await offersOf(open.riders[1]!), []);

  // Run out: whichever gets the order lock first, the accept fails and the next rider gets the order.
  const late = await setup([100, 500]);
  const second = await readyOrder(late.customer, late.restaurant);
  await dispatcher.drain();
  const [lateOffer] = await offersOf(late.riders[0]!);
  await expireOffers(second.id);
  const [lost] = await Promise.all([accept(late.riders[0]!, lateOffer!.offer_id), dispatcher.drain()]);
  assert.equal(lost.status, 409);
  assert.equal(lost.body.error.code, "OFFER_EXPIRED");
  await dispatcher.drain();
  assert.equal((await offersOf(late.riders[1]!))[0]?.order_id, second.id);
  await assertLoadsMatch([...open.riders, ...late.riders]);
});

test("a double-tapped accept assigns the order once, and nobody else can take the offer", async () => {
  const { riders, restaurant, customer } = await setup([100, 200]);
  const order = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(riders[0]!);

  const taps = await Promise.all(Array.from({ length: 5 }, () => accept(riders[0]!, offer!.offer_id)));
  assert.deepEqual(new Set(taps.map((tap) => tap.status)), new Set([200]));
  assert.equal((await historyOf(order.id)).filter((type) => type === "RIDER_ASSIGNED").length, 1);
  assert.equal((await accept(riders[1]!, offer!.offer_id)).status, 404, "another rider");
  const asCustomer = await call("POST", `/api/riders/${riders[0]!.id}/offers/${offer!.offer_id}/accept`, customer.token);
  assert.equal(asCustomer.status, 403);
  await assertLoadsMatch(riders);
});

test("declining passes the order to the next rider at once", async () => {
  const { riders, restaurant, customer } = await setup([100, 300]);
  const order = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(riders[0]!);

  assert.equal((await decline(riders[0]!, offer!.offer_id)).body.status, "DECLINED");
  assert.equal((await decline(riders[0]!, offer!.offer_id)).status, 200, "declining twice is harmless");
  await dispatcher.drain();
  assert.equal((await offersOf(riders[1]!))[0]?.order_id, order.id);
  assert.deepEqual(await offersOf(riders[0]!), []);
  const after = await accept(riders[0]!, offer!.offer_id);
  assert.deepEqual([after.status, after.body.error.code], [409, "OFFER_DECLINED"]);
  await assertLoadsMatch(riders);
});

test("cancelling a READY order withdraws its offer or releases its rider", async () => {
  const admin = await createAdmin();
  const { riders, restaurant, customer } = await setup([100], 1);
  const cancel = (orderId: string) =>
    call("POST", `/api/orders/${orderId}/status`, admin.token, { status: "CANCELLED", reason: "kitchen fire" });

  const offered = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  assert.equal((await cancel(offered.id)).status, 200);
  assert.deepEqual(await offersOf(riders[0]!), []);
  assert.equal((await pool.query("SELECT 1 FROM dispatch_jobs WHERE order_id = $1", [offered.id])).rowCount, 0);

  const assigned = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(riders[0]!);
  assert.equal((await accept(riders[0]!, offer!.offer_id)).status, 200);
  assert.equal((await cancel(assigned.id)).status, 200);
  await assertLoadsMatch(riders);
  assert.equal((await riderLoads([riders[0]!.id]))[0]!.load, 0);
});

test("delivering frees the rider's slot for the next order", async () => {
  const { riders, restaurant, customer } = await setup([100], 1);
  const rider = riders[0]!;
  const first = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  await accept(rider, (await offersOf(rider))[0]!.offer_id);

  const second = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  assert.deepEqual(await offersOf(rider), [], "full");
  for (const status of ["PICKED_UP", "DELIVERED"]) {
    assert.equal((await call("POST", `/api/orders/${first.id}/status`, rider.token, { status })).status, 200);
  }
  await pool.query("UPDATE dispatch_jobs SET run_at = now() WHERE order_id = $1", [second.id]);
  await dispatcher.drain();
  assert.equal((await offersOf(rider))[0]?.order_id, second.id);
  await assertLoadsMatch(riders);
});

test("parallel workers and riders never double-assign an order or exceed a rider's capacity", async () => {
  const near = nextPoint();
  const actors = await createActors({ riders: 20, restaurants: 3, customers: 10, rider_capacity: 2 }, near);
  await Promise.all(actors.riders.map((rider, index) => ping(rider, metresNorth(near, 50 + index * 90))));
  const orders = await Promise.all(
    Array.from({ length: 60 }, (_, index) => readyOrder(actors.customers[index % 10]!, actors.restaurants[index % 3]!)),
  );
  const orderIds = orders.map((order) => order.id);
  const held = () =>
    pool.query(
      `SELECT rider_id, count(*)::int AS n FROM orders
       WHERE id = ANY($1) AND status IN ('READY', 'PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id`,
      [orderIds],
    );

  // Watch every rider's load while everything runs at once.
  let watching = true;
  let overCapacity = 0;
  const watcher = (async () => {
    while (watching) {
      overCapacity += (await held()).rows.filter((row) => row.n > 2).length;
      await sleep(20);
    }
  })();

  // Four worker loops plus four extra drains: eight workers competing for the same queue.
  dispatcher.start();
  const extraWorkers = Array.from({ length: 4 }, () => dispatcher.drain());

  // Every rider double-taps every offer. In the second phase they also deliver, which frees slots.
  const work = (deliver: boolean, until: () => Promise<boolean>) =>
    Promise.all(
      actors.riders.map(async (rider) => {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && !(await until())) {
          for (const offer of await offersOf(rider)) {
            const [first] = await Promise.all([accept(rider, offer.offer_id), accept(rider, offer.offer_id)]);
            if (deliver && first.status === 200) {
              for (const status of ["PICKED_UP", "DELIVERED"]) {
                await call("POST", `/api/orders/${offer.order_id}/status`, rider.token, { status });
              }
            }
          }
          await sleep(15);
        }
      }),
    );
  const count = async (where: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM orders WHERE id = ANY($1) AND ${where}`, [orderIds])).rows[0].n;

  // Phase 1: 40 slots for 60 orders. Exactly 40 get a rider.
  await work(false, async () => (await count("rider_id IS NOT NULL")) >= 40);
  await sleep(100);
  assert.equal(await count("rider_id IS NOT NULL"), 40);
  assert.deepEqual(
    (await held()).rows.map((row) => row.n),
    Array(20).fill(2),
  );

  // Phase 2: riders deliver, freeing slots, until every order is delivered.
  await work(true, async () => (await count("status = 'DELIVERED'")) === 60);
  // Phase 1 left orders assigned but not delivered. Deliver those too.
  const { rows: leftovers } = await pool.query(
    "SELECT id, rider_id FROM orders WHERE id = ANY($1) AND status = 'READY' AND rider_id IS NOT NULL",
    [orderIds],
  );
  for (const order of leftovers) {
    const rider = actors.riders.find((candidate) => candidate.id === order.rider_id)!;
    for (const status of ["PICKED_UP", "DELIVERED"]) {
      await call("POST", `/api/orders/${order.id}/status`, rider.token, { status });
    }
  }
  if (leftovers.length > 0) await work(true, async () => (await count("status = 'DELIVERED'")) === 60);

  watching = false;
  await watcher;
  await dispatcher.stop();
  await Promise.all(extraWorkers);

  assert.equal(await count("status = 'DELIVERED'"), 60);
  assert.equal(overCapacity, 0, "a rider held more than 2 orders at some moment");
  const assignments = await pool.query(
    `SELECT order_id, count(*)::int AS n FROM order_events
     WHERE order_id = ANY($1) AND type = 'RIDER_ASSIGNED' GROUP BY order_id`,
    [orderIds],
  );
  assert.equal(assignments.rowCount, 60);
  assert.ok(assignments.rows.every((row) => row.n === 1), "an order was assigned twice");
  const accepted = await pool.query(
    "SELECT count(*)::int AS n FROM offers WHERE order_id = ANY($1) AND status = 'ACCEPTED'",
    [orderIds],
  );
  assert.equal(accepted.rows[0].n, 60);
  await assertLoadsMatch(actors.riders);
  assert.ok((await riderLoads(actors.riders.map((rider) => rider.id))).every((rider) => rider.load === 0));
});

test("a READY order wakes an idle worker at once, without waiting for its next poll", async () => {
  // A worker that polls only once a minute: only the notification sent with READY can wake it in time.
  const slow = await startApp({
    dispatch: { workerEnabled: false, concurrency: 1, pollMs: 60_000, radiusM: 5000, offerTimeoutS: 30, retryS: 1 },
  });
  const actors = await slow.createActors({ riders: 1, restaurants: 1, customers: 1 });
  const rider = actors.riders[0]!;
  slow.dispatcher.start();
  await sleep(200); // The loop finds nothing and goes idle.

  const readyAt = Date.now();
  const order = await slow.readyOrder(actors.customers[0]!, actors.restaurants[0]!);
  let offered = false;
  while (!offered && Date.now() - readyAt < 3000) {
    offered = (await slow.offersOf(rider)).some((offer) => offer.order_id === order.id);
    if (!offered) await sleep(20);
  }
  assert.ok(offered, "no offer within 3 seconds, so the worker was not woken");
  await slow.dispatcher.stop();
});
