import assert from "node:assert/strict";
import { test } from "node:test";
import { metresNorth, nextPoint, startApp } from "./helpers.ts";

const { call, dispatcher, createActors, createAdmin, readyOrder, offersOf, accept, riderLoads } = await startApp();

type Point = { lat: number; lng: number };
type Actor = { id: string; token: string };

const ping = (rider: Actor, point: Point) => call("POST", `/api/riders/${rider.id}/location`, rider.token, point);

/**
 * Two riders near one restaurant. The `carrier` takes a first order, then rides away, so that the
 * `free` rider is now the nearer one. Any later preference for the carrier is batching, not distance.
 */
async function carrierAndFreeRider() {
  const point = nextPoint();
  const actors = await createActors({ riders: 2, restaurants: 1, customers: 1, rider_capacity: 2 }, point);
  const [carrier, free] = actors.riders as [Actor, Actor];
  const restaurant = actors.restaurants[0]!;
  const customer = actors.customers[0]!;
  await ping(carrier, metresNorth(point, 100));
  await ping(free, metresNorth(point, 1500));

  const firstDrop = metresNorth(point, 3000);
  const first = await readyOrder(customer, restaurant, firstDrop);
  await dispatcher.drain();
  const offer = (await offersOf(carrier)).find((candidate) => candidate.order_id === first.id);
  assert.ok(offer, "the nearest rider gets the first order");
  assert.equal((await accept(carrier, offer.offer_id)).status, 200);
  await ping(carrier, metresNorth(point, 2500));
  return { point, carrier, free, restaurant, customer, first, firstDrop };
}

test("a second order from the same restaurant, going the same way, joins the rider already collecting the first", async () => {
  const { carrier, free, restaurant, customer, first, firstDrop } = await carrierAndFreeRider();
  const second = await readyOrder(customer, restaurant, metresNorth(firstDrop, 500));
  await dispatcher.drain();

  const offer = (await offersOf(carrier)).find((candidate) => candidate.order_id === second.id);
  assert.ok(offer, "offered to the rider who already has an order there, though another rider is nearer");
  assert.equal(offer.batched_with, first.id);
  assert.equal(offer.surge, false);
  assert.equal((await offersOf(free)).length, 0);
  assert.equal((await accept(carrier, offer.offer_id)).status, 200);

  const loads = await riderLoads([carrier.id]);
  assert.deepEqual(
    loads.map(({ load, capacity, held }) => ({ load, capacity, held })),
    [{ load: 2, capacity: 2, held: 2 }],
  );

  const { body } = await call("GET", `/api/orders/${second.id}`, customer.token);
  const sent = body.history.find((entry: { type: string }) => entry.type === "OFFER_SENT");
  assert.equal(sent.details.batched_with, first.id);
});

test("when the drops are 3 km apart, the order goes to the nearest rider instead", async () => {
  const { carrier, free, restaurant, customer, firstDrop } = await carrierAndFreeRider();
  const second = await readyOrder(customer, restaurant, metresNorth(firstDrop, 3000));
  await dispatcher.drain();

  const offer = (await offersOf(free)).find((candidate) => candidate.order_id === second.id);
  assert.ok(offer, "the nearest free rider gets it");
  assert.equal(offer.batched_with, null);
  assert.equal((await offersOf(carrier)).length, 0);
});

test("in surge, the same 3 km apart orders share a ride, and ops can see the surge", async () => {
  const { carrier, restaurant, customer, first, firstDrop } = await carrierAndFreeRider();
  // Four orders wait and three slots are free (two on the free rider, one on the carrier): surge.
  const second = await readyOrder(customer, restaurant, metresNorth(firstDrop, 3000));
  for (let i = 0; i < 3; i += 1) await readyOrder(customer, restaurant);

  const admin = await createAdmin();
  const surge = await call("GET", "/api/ops/surge", admin.token);
  assert.equal(surge.status, 200);
  const area = surge.body.areas.find((candidate: { restaurant_id: string }) => candidate.restaurant_id === restaurant.id);
  assert.deepEqual({ waiting: area.waiting, free_slots: area.free_slots, surge: area.surge }, {
    waiting: 4,
    free_slots: 3,
    surge: true,
  });
  assert.equal((await call("GET", "/api/ops/surge", customer.token)).status, 403);

  await dispatcher.drain();
  const offer = (await offersOf(carrier)).find((candidate) => candidate.order_id === second.id);
  assert.ok(offer, "in surge the carrier takes the second order on the same ride");
  assert.equal(offer.batched_with, first.id);
  assert.equal(offer.surge, true);

  const { body } = await call("GET", `/api/orders/${second.id}`, customer.token);
  const sent = body.history.find((entry: { type: string }) => entry.type === "OFFER_SENT");
  assert.deepEqual(sent.details.surge, { waiting: 4, free_slots: 3 });
});

test("a full rider is never offered a shared ride", async () => {
  const point = nextPoint();
  const actors = await createActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 }, point);
  const [rider, restaurant, customer] = [actors.riders[0]!, actors.restaurants[0]!, actors.customers[0]!];
  await ping(rider, metresNorth(point, 100));
  const first = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  const [offer] = await offersOf(rider);
  assert.equal(offer?.order_id, first.id);
  await accept(rider, offer.offer_id);

  const second = await readyOrder(customer, restaurant);
  await dispatcher.drain();
  assert.deepEqual(await offersOf(rider), []);
  const { body } = await call("GET", `/api/orders/${second.id}`, customer.token);
  assert.ok(body.history.some((entry: { type: string }) => entry.type === "NO_RIDER_NEARBY"));
});
