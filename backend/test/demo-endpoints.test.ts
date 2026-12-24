import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { metresNorth, nextPoint, startApp } from "./helpers.ts";

// A stand-in for frontend/dist.
const staticDir = mkdtempSync(join(tmpdir(), "tomato-static-"));
mkdirSync(join(staticDir, "assets"));
writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Tomato Live</title>");
writeFileSync(join(staticDir, "assets", "app-3f9a.js"), "console.log('app')");

const { call, app, createActors, scenario } = await startApp({ staticDir });

test("restaurants are listed nearest first when a point is given", async () => {
  const far = nextPoint();
  const near = metresNorth(far, 3000);
  const [a, b] = [await createActors({ restaurants: 1 }, far), await createActors({ restaurants: 1 }, near)];
  const { customers } = await createActors({ customers: 1 }, near);
  const { status, body } = await call("GET", `/api/restaurants?lat=${near.lat}&lng=${near.lng}&limit=2`, customers[0]!.token);
  assert.equal(status, 200);
  assert.deepEqual(
    body.restaurants.map((restaurant: { id: string }) => restaurant.id),
    [b.restaurants[0]!.id, a.restaurants[0]!.id],
  );
  assert.equal(body.restaurants[0].distance_m, 0);
  assert.ok(Math.abs(body.restaurants[1].distance_m - 3000) < 30);
  assert.equal((await call("GET", "/api/restaurants")).status, 401);
});

test("mock checkout pays for the customer's own order through the signed webhook", async () => {
  const { customer, rider, order } = await scenario();
  const paid = await call("POST", "/api/payments/mock-checkout", customer.token, { order_id: order.id });
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.body, { received: true, duplicate: false, ignored: false });
  const { body } = await call("GET", `/api/orders/${order.id}`, customer.token);
  assert.equal(body.payment_status, "PAID");
  assert.ok(body.history.some((entry: { type: string }) => entry.type === "PAYMENT_PAID"));

  const other = (await createActors({ customers: 1 })).customers[0]!;
  assert.equal((await call("POST", "/api/payments/mock-checkout", other.token, { order_id: order.id })).status, 404);
  assert.equal((await call("POST", "/api/payments/mock-checkout", rider.token, { order_id: order.id })).status, 403);
});

test("mock checkout does not exist unless it is switched on", async () => {
  const production = await startApp({ mockPaymentsEnabled: false });
  const { customer, order } = await production.scenario();
  const response = await production.call("POST", "/api/payments/mock-checkout", customer.token, { order_id: order.id });
  assert.equal(response.status, 404);
});

test("the built frontend is served at /, hashed assets are cached for good, and the API keeps its JSON 404s", async () => {
  const page = await app.inject({ method: "GET", url: "/" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"] as string, /text\/html/);
  assert.equal(page.headers["cache-control"], "no-cache");

  const asset = await app.inject({ method: "GET", url: "/assets/app-3f9a.js" });
  assert.equal(asset.statusCode, 200);
  assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");

  const missing = await call("GET", "/api/nothing-here");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "NOT_FOUND");
  assert.equal((await call("GET", "/health")).status, 200);
});
