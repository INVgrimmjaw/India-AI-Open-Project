import assert from "node:assert/strict";
import { test } from "node:test";
import { NEAR, startApp } from "./helpers.ts";

const { call } = await startApp();

test("the eval hook returns the shape the brief asks for, with tokens that work", async () => {
  const { status, body } = await call("POST", "/api/eval/actors", undefined, {
    riders: 3,
    restaurants: 2,
    customers: 1,
    near: NEAR,
    rider_capacity: 4,
  });
  assert.equal(status, 201);
  assert.deepEqual([body.riders.length, body.restaurants.length, body.customers.length], [3, 2, 1]);
  assert.deepEqual(Object.keys(body.riders[0]).sort(), ["capacity", "id", "token"]);
  assert.equal(body.riders[0].capacity, 4);
  const me = await call("GET", "/api/auth/me", body.restaurants[0].token);
  assert.deepEqual([me.body.id, me.body.role], [body.restaurants[0].id, "restaurant"]);

  // Riders start online where the test asked, so they can be offered orders before their first ping.
  const rider = await call("GET", `/api/riders/${body.riders[0].id}`, body.riders[0].token);
  assert.equal(rider.body.online, true);
  assert.deepEqual(rider.body.location, NEAR);
});

test("the eval hook does not exist unless it is switched on", async () => {
  const production = await startApp({ evalHooksEnabled: false });
  const response = await production.call("POST", "/api/eval/actors", undefined, { riders: 1, near: NEAR });
  assert.equal(response.status, 404);
});

test("the OpenAPI document lists every endpoint", async () => {
  const { status, body } = await call("GET", "/docs/json");
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body.paths).sort(), [
    "/api/auth/login",
    "/api/auth/me",
    "/api/auth/register",
    "/api/eval/actors",
    "/api/ops/delays",
    "/api/ops/surge",
    "/api/orders",
    "/api/orders/{id}",
    "/api/orders/{id}/status",
    "/api/orders/{id}/track",
    "/api/payments/mock-checkout",
    "/api/payments/webhook",
    "/api/restaurants",
    "/api/riders/{id}",
    "/api/riders/{id}/location",
    "/api/riders/{id}/offers",
    "/api/riders/{id}/offers/{offerId}/accept",
    "/api/riders/{id}/offers/{offerId}/decline",
    "/api/support/ask",
    "/health",
  ]);
});

test("the order example shown in the docs creates an order", async () => {
  const docs = await call("GET", "/docs/json");
  const { example } = docs.body.paths["/api/orders"].post.requestBody.content["application/json"];
  const { body: actors } = await call("POST", "/api/eval/actors", undefined, { restaurants: 1, customers: 1, near: NEAR });
  const order = { ...example, restaurant_id: actors.restaurants[0].id };
  const placed = await call("POST", "/api/orders", actors.customers[0].token, order, { "idempotency-key": "docs-example" });
  assert.equal(placed.status, 201);
  assert.equal(placed.body.total, 180);
});

test("the health check reaches the database", async () => {
  assert.deepEqual((await call("GET", "/health")).body, { status: "ok" });
});
