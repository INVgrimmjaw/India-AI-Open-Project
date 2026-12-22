import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { orderBody, startApp } from "./helpers.ts";

const { pool, call, createActors, scenario } = await startApp();

const place = (token: string, body: object, key: string = randomUUID()) =>
  call("POST", "/api/orders", token, body, { "idempotency-key": key });

test("an order goes from PLACED to DELIVERED and keeps its history", async () => {
  const { customer, restaurant, rider, order, setStatus, assignRider, pay } = await scenario();
  assert.equal(order.status, "PLACED");
  assert.equal(order.total, 250.5);

  assert.equal((await pay()).status, 200);
  assert.equal((await setStatus(restaurant.token, "ACCEPTED")).status, 200);
  assert.equal((await setStatus(restaurant.token, "READY")).status, 200);
  assert.equal((await assignRider()).status, 200);
  assert.equal((await setStatus(rider.token, "PICKED_UP")).status, 200);
  assert.equal((await setStatus(rider.token, "DELIVERED")).body.status, "DELIVERED");

  const { body } = await call("GET", `/api/orders/${order.id}`, customer.token);
  assert.deepEqual(
    body.history.map((entry: { type: string; to_status: string | null }) => entry.to_status ?? entry.type),
    ["PLACED", "PAYMENT_PAID", "ACCEPTED", "READY", "OFFER_SENT", "RIDER_ASSIGNED", "PICKED_UP", "DELIVERED"],
  );
});

test("an illegal move is a 409 that names the legal ones, and changes nothing", async () => {
  const { customer, restaurant, order, setStatus, pay } = await scenario();
  await pay();
  const response = await setStatus(restaurant.token, "DELIVERED");
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, "INVALID_TRANSITION");
  assert.deepEqual(response.body.error.details.allowed, ["ACCEPTED", "CANCELLED"]);
  assert.equal((await call("GET", `/api/orders/${order.id}`, customer.token)).body.status, "PLACED");
  assert.equal((await setStatus(restaurant.token, "COOKING")).status, 400);
});

test("ten retries at once create one order", async () => {
  const actors = await createActors({ restaurants: 1, customers: 1 });
  const [customer, restaurant] = [actors.customers[0]!, actors.restaurants[0]!];
  const key = randomUUID();
  const body = orderBody(restaurant.id);
  const responses = await Promise.all(Array.from({ length: 10 }, () => place(customer.token, body, key)));

  assert.ok(responses.every((response) => response.status === 201));
  assert.equal(new Set(responses.map((response) => response.body.id)).size, 1);
  assert.equal(responses.filter((response) => response.headers["idempotency-replayed"] !== "true").length, 1);

  const counts = await pool.query(
    `SELECT (SELECT count(*) FROM orders WHERE customer_id = $1) AS orders,
            (SELECT count(*) FROM order_events WHERE actor_id = $1) AS events`,
    [customer.id],
  );
  assert.deepEqual(counts.rows[0], { orders: 1, events: 1 });
});

test("a key is tied to one body and one customer", async () => {
  const actors = await createActors({ restaurants: 1, customers: 2 });
  const [first, second] = [actors.customers[0]!, actors.customers[1]!];
  const body = orderBody(actors.restaurants[0]!.id);
  const key = randomUUID();
  const original = await place(first.token, body, key);

  // The same order with its JSON fields in another order is still the same order.
  const reordered = await place(first.token, { drop: body.drop, items: body.items, restaurant_id: body.restaurant_id }, key);
  assert.equal(reordered.body.id, original.body.id);

  const changed = await place(first.token, { ...body, items: [{ name: "Lassi", quantity: 1, price: 60 }] }, key);
  assert.equal(changed.status, 422);
  assert.equal(changed.body.error.code, "IDEMPOTENCY_KEY_REUSED");

  const other = await place(second.token, body, key);
  assert.equal(other.status, 201);
  assert.notEqual(other.body.id, original.body.id);
});

test("invalid orders are refused", async () => {
  const actors = await createActors({ restaurants: 1, customers: 1 });
  const { token } = actors.customers[0]!;
  const body = orderBody(actors.restaurants[0]!.id);
  const item = { name: "Naan", quantity: 1, price: 25 };

  assert.equal((await call("POST", "/api/orders", token, body)).status, 400, "no Idempotency-Key");
  const invalid = [
    { ...body, items: [] },
    { ...body, items: [{ ...item, quantity: 0 }] },
    { ...body, items: [{ ...item, quantity: "2" }] },
    { ...body, items: [{ ...item, price: -5 }] },
    { ...body, items: [{ ...item, price: 10.005 }] },
    { ...body, drop: { lat: null, lng: 77 } },
    { ...body, drop: { lat: 91, lng: 77 } },
    { ...body, restaurant_id: "not-a-uuid" },
  ];
  for (const candidate of invalid) {
    const response = await place(token, candidate);
    assert.equal(response.status, 400, JSON.stringify(candidate));
    assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }
  assert.equal((await place(token, { ...body, restaurant_id: randomUUID() })).status, 404);
});

test("only the people in an order can see or change it", async () => {
  const { customer, restaurant, rider, admin, order, setStatus } = await scenario();
  const stranger = (await createActors({ customers: 1 })).customers[0]!;
  const read = (token?: string) => call("GET", `/api/orders/${order.id}`, token);

  assert.equal((await read(customer.token)).status, 200);
  assert.equal((await read(restaurant.token)).status, 200);
  assert.equal((await read(admin.token)).status, 200);
  assert.equal((await read(stranger.token)).status, 403);
  assert.equal((await read(rider.token)).status, 403, "a rider who is not assigned");
  assert.equal((await read()).status, 401);
  assert.equal((await setStatus(stranger.token, "CANCELLED")).status, 403);
  assert.equal((await call("GET", `/api/orders/${randomUUID()}`, admin.token)).status, 404);
  assert.equal((await place(restaurant.token, orderBody(restaurant.id))).status, 403, "only customers order");
});

test("cancelling follows the rules and marks paid orders for refund", async () => {
  const unpaid = await scenario();
  const cancelled = await unpaid.setStatus(unpaid.customer.token, "CANCELLED", "ordered by mistake");
  assert.equal(cancelled.body.status, "CANCELLED");
  assert.equal(cancelled.body.payment_status, "PENDING");

  const paid = await scenario();
  await paid.pay();
  await paid.setStatus(paid.restaurant.token, "ACCEPTED");
  assert.equal((await paid.setStatus(paid.customer.token, "CANCELLED")).status, 403, "too late for the customer");
  const refund = await paid.setStatus(paid.restaurant.token, "CANCELLED", "out of paneer");
  assert.equal(refund.body.payment_status, "REFUND_DUE");
  const { body } = await call("GET", `/api/orders/${paid.order.id}`, paid.customer.token);
  assert.equal(body.history.at(-1).reason, "out of paneer");
});

test("when accept and cancel race, exactly one wins", async () => {
  const { customer, restaurant, order, setStatus, pay } = await scenario();
  await pay();
  const results = await Promise.all([
    setStatus(restaurant.token, "ACCEPTED"),
    setStatus(customer.token, "CANCELLED"),
  ]);
  assert.equal(results.filter((result) => result.status === 200).length, 1);
  const winner = results.find((result) => result.status === 200)!;
  assert.equal((await call("GET", `/api/orders/${order.id}`, customer.token)).body.status, winner.body.status);
});

test("the list holds only the caller's orders, newest first, in pages", async () => {
  const actors = await createActors({ restaurants: 1, customers: 2 });
  const [customer, other] = [actors.customers[0]!, actors.customers[1]!];
  const body = orderBody(actors.restaurants[0]!.id);
  await place(other.token, body);
  const ids: string[] = [];
  for (let index = 0; index < 52; index++) ids.unshift((await place(customer.token, body)).body.id);

  const idsOf = (response: { body: { orders: { id: string }[] } }) => response.body.orders.map((order) => order.id);
  const first = idsOf(await call("GET", "/api/orders", customer.token));
  assert.deepEqual(first, ids.slice(0, 50));
  assert.deepEqual(idsOf(await call("GET", `/api/orders?before=${first.at(-1)}`, customer.token)), ids.slice(50));
  assert.deepEqual(idsOf(await call("GET", "/api/orders?status=READY", customer.token)), []);
});

test("the database itself refuses an unpaid order past PLACED", async () => {
  const { order } = await scenario();
  await assert.rejects(pool.query("UPDATE orders SET status = 'ACCEPTED' WHERE id = $1", [order.id]), /check constraint/);
});
