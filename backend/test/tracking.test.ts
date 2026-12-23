import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createTrackingHub } from "../src/modules/tracking/hub.ts";
import { loadOrderFacts } from "../src/modules/tracking/facts.ts";
import { metresNorth, nextPoint, openStream, paymentEvent, startApp } from "./helpers.ts";

const env = await startApp();
const { call, pool, dispatcher, createActors, sendWebhook, offersOf, accept } = env;
const base = await env.listen();

/** A customer, restaurant and rider at a fresh spot, and an order to a drop 3 km north of the restaurant. */
async function setup() {
  const near = nextPoint();
  const actors = await createActors({ riders: 1, restaurants: 1, customers: 1 }, near);
  const [customer, restaurant, rider] = [actors.customers[0]!, actors.restaurants[0]!, actors.riders[0]!];
  const placed = await call(
    "POST",
    "/api/orders",
    customer.token,
    {
      restaurant_id: restaurant.id,
      items: [{ name: "Thali", quantity: 1, price: 150 }],
      drop: metresNorth(near, 3000),
    },
    { "idempotency-key": randomUUID() },
  );
  const order = placed.body as { id: string; total: number };
  return {
    near,
    customer,
    restaurant,
    rider,
    order,
    setStatus: (token: string, status: string) => call("POST", `/api/orders/${order.id}/status`, token, { status }),
    pay: () => sendWebhook(paymentEvent(order.id, order.total)),
    ping: (point: { lat: number; lng: number }) => call("POST", `/api/riders/${rider.id}/location`, rider.token, point),
    track: (token: string = customer.token, headers: Record<string, string> = {}) =>
      openStream(`${base}/api/orders/${order.id}/track`, token, headers),
  };
}

test("the stream opens with a snapshot: status, ETA and the promised time", async () => {
  const { track, order } = await setup();
  const stream = await track();
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);

  const first = await stream.next();
  assert.equal(first.type, "snapshot");
  assert.equal(first.id, "1");
  assert.equal(first.order_id, order.id);
  assert.equal(first.status, "PLACED");
  assert.equal(first.total, 150);
  assert.equal(first.rider, null);
  assert.equal(first.eta.stage, "AWAITING_PAYMENT");
  // A fresh order is due exactly when it was promised.
  assert.equal(Date.parse(first.eta.arrives_at!) - Date.parse(first.promised_at as string) < 5000, true);
  assert.equal(first.late, false);
  stream.close();
});

test("status changes and rider movement arrive live, and the ETA falls as the rider nears", async () => {
  const s = await setup();
  const stream = await s.track();
  await stream.next((event) => event.type === "snapshot");

  await s.pay();
  const paid = await stream.next((event) => event.type === "status");
  assert.deepEqual([paid.payment_status, paid.eta.stage], ["PAID", "AWAITING_RESTAURANT"]);

  await s.setStatus(s.restaurant.token, "ACCEPTED");
  assert.equal((await stream.next((event) => event.type === "status")).eta.stage, "PREPARING");
  await s.setStatus(s.restaurant.token, "READY");
  assert.equal((await stream.next((event) => event.status === "READY")).eta.stage, "FINDING_RIDER");

  await dispatcher.drain();
  const offer = (await offersOf(s.rider)).find((candidate) => candidate.order_id === s.order.id)!;
  assert.equal((await accept(s.rider, offer.offer_id)).status, 200);
  const assigned = await stream.next((event) => event.type === "status" && event.rider !== null);
  assert.equal(assigned.rider!.id, s.rider.id);
  assert.equal(assigned.eta.stage, "TO_RESTAURANT");

  await s.setStatus(s.rider.token, "PICKED_UP");
  assert.equal((await stream.next((event) => event.status === "PICKED_UP")).eta.stage, "TO_CUSTOMER");

  await s.ping(metresNorth(s.near, 1000));
  const far = await stream.next((event) => event.type === "location");
  assert.deepEqual(far.rider!.location, metresNorth(s.near, 1000));
  assert.equal(far.rider!.online, true);
  await s.ping(metresNorth(s.near, 2500));
  const close = await stream.next((event) => event.type === "location");
  assert.ok(close.eta.seconds! < far.eta.seconds!, `${close.eta.seconds} should be below ${far.eta.seconds}`);
  assert.ok(Math.abs(close.eta.distance_m! - 500) < 10, String(close.eta.distance_m));

  await s.setStatus(s.rider.token, "DELIVERED");
  const delivered = await stream.next((event) => event.status === "DELIVERED");
  assert.deepEqual([delivered.eta.stage, delivered.eta.seconds], ["DELIVERED", 0]);
  await stream.ended();
  // Event ids count up, so a client can tell it missed nothing it needs: each event is the full state anyway.
  const ids = stream.events.map((event) => Number(event.id));
  assert.deepEqual(
    ids,
    [...ids].sort((a, b) => a - b),
  );
});

test("only people on the order can follow it, and refusals use the usual error format", async () => {
  const s = await setup();
  const stranger = (await createActors({ customers: 1 })).customers[0]!;

  const refused = await s.track(stranger.token);
  assert.equal(refused.status, 403);
  assert.equal((refused.body as { error: { code: string } }).error.code, "FORBIDDEN");
  assert.equal((await openStream(`${base}/api/orders/${s.order.id}/track`)).status, 401);
  assert.equal((await openStream(`${base}/api/orders/${randomUUID()}/track`, s.customer.token)).status, 404);

  // The restaurant may follow its own order.
  const kitchen = await s.track(s.restaurant.token);
  assert.equal(kitchen.status, 200);
  kitchen.close();
});

test("a finished order sends one snapshot and ends; a reconnect gets 204 so EventSource stops", async () => {
  const s = await setup();
  await s.setStatus(s.customer.token, "CANCELLED");

  const stream = await s.track();
  assert.equal((await stream.next()).status, "CANCELLED");
  await stream.ended();
  assert.equal(stream.events.length, 1);

  const reconnect = await s.track(s.customer.token, { "last-event-id": "1" });
  assert.equal(reconnect.status, 204);
});

test("changes that land while the stream is still reading each reach it as their own event, in order", async () => {
  const s = await setup();
  const stream = await s.track();
  await stream.next();

  // Hold up the stream's reads: they join rider_locations, which the order changes never touch.
  const blocker = await pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE rider_locations IN ACCESS EXCLUSIVE MODE");
    await s.pay();
    await sleep(100); // The read for the payment is now waiting on the lock.
    await s.setStatus(s.restaurant.token, "ACCEPTED");
    await s.setStatus(s.restaurant.token, "READY");
    await sleep(100);
  } finally {
    await blocker.query("COMMIT");
    blocker.release();
  }

  const seen: string[] = [];
  for (;;) {
    const event = await stream.next((candidate) => candidate.type === "status");
    seen.push(`${event.status}/${event.payment_status}`);
    if (event.status === "READY") break;
  }
  assert.deepEqual(seen, ["PLACED/PAID", "ACCEPTED/PAID", "READY/PAID"]);
  stream.close();
});

test("a change made through another API instance reaches a stream on this one", async () => {
  const other = await startApp();
  const s = await setup();
  const stream = await s.track();
  await stream.next();

  // Paid through the other instance: only a Postgres notification can tell this instance about it.
  await other.sendWebhook(paymentEvent(s.order.id, s.order.total));
  const event = await stream.next((candidate) => candidate.type === "status");
  assert.equal(event.payment_status, "PAID");
  stream.close();
});

test("an idle stream gets keep-alive comments, and closing it unsubscribes", async () => {
  const s = await setup();
  const listener = { on() {}, onReconnect() {}, start: async () => {}, stop: async () => {} };
  const hub = createTrackingHub(pool, listener, { offlineAfterS: 60, pollMs: 1000, heartbeatMs: 20 }, console as never);
  let heartbeats = 0;
  const unsubscribe = hub.subscribe(await loadOrderFacts(pool, s.order.id), {
    send() {},
    heartbeat: () => (heartbeats += 1),
    end() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(heartbeats >= 2, `only ${heartbeats} heartbeats`);
  assert.equal(hub.streamCount(), 1);
  unsubscribe();
  assert.equal(hub.streamCount(), 0);
});
