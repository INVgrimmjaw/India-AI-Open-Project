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
    "/api/orders",
    "/api/orders/{id}",
    "/api/orders/{id}/status",
    "/api/payments/webhook",
    "/health",
  ]);
});

test("the health check reaches the database", async () => {
  assert.deepEqual((await call("GET", "/health")).body, { status: "ok" });
});
