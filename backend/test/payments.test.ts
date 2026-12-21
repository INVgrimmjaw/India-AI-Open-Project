import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { signPayload } from "../src/modules/payments/signature.ts";
import { paymentEvent, startApp, WEBHOOK_SECRET } from "./helpers.ts";

const { pool, call, scenario, sendWebhook } = await startApp();

const paymentStatus = async (orderId: string, token: string) =>
  (await call("GET", `/api/orders/${orderId}`, token)).body.payment_status;
const eventCount = async (orderId: string) =>
  (await pool.query("SELECT count(*) AS n FROM payment_events WHERE order_id = $1", [orderId])).rows[0].n;

test("an order can be accepted only after its payment succeeds", async () => {
  const { restaurant, setStatus, pay } = await scenario();
  const early = await setStatus(restaurant.token, "ACCEPTED");
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, "PAYMENT_REQUIRED");
  assert.deepEqual((await pay()).body, { received: true, duplicate: false, ignored: false });
  assert.equal((await setStatus(restaurant.token, "ACCEPTED")).status, 200);
});

test("forged and stale webhooks are refused and change nothing", async () => {
  const { customer, order } = await scenario();
  const raw = paymentEvent(order.id, order.total);
  const now = Math.floor(Date.now() / 1000);
  const attempts = {
    "no signature": "",
    "wrong secret": signPayload("guess", raw),
    "signature of another body": signPayload(WEBHOOK_SECRET, paymentEvent(order.id, 1)),
    "ten minutes old": signPayload(WEBHOOK_SECRET, raw, now - 600),
    "ten minutes ahead": signPayload(WEBHOOK_SECRET, raw, now + 600),
  };
  for (const [name, signature] of Object.entries(attempts)) {
    assert.equal((await sendWebhook(raw, signature)).status, 401, name);
  }
  assert.equal(await paymentStatus(order.id, customer.token), "PENDING");
  assert.equal(await eventCount(order.id), 0);
});

test("the signature covers the exact bytes, so unusual spacing still verifies", async () => {
  const { customer, order } = await scenario();
  const spaced = JSON.stringify(JSON.parse(paymentEvent(order.id, order.total)), null, 3);
  assert.equal((await sendWebhook(spaced)).status, 200);
  assert.equal(await paymentStatus(order.id, customer.token), "PAID");
});

test("the same event delivered ten times at once is applied once", async () => {
  const { customer, order, pay } = await scenario();
  const id = `evt_${randomUUID()}`;
  const results = await Promise.all(Array.from({ length: 10 }, () => pay({ id })));
  assert.ok(results.every((result) => result.status === 200));
  assert.equal(results.filter((result) => !result.body.duplicate).length, 1);
  assert.equal(await eventCount(order.id), 1);
  const { body } = await call("GET", `/api/orders/${order.id}`, customer.token);
  assert.equal(body.history.filter((entry: { type: string }) => entry.type === "PAYMENT_PAID").length, 1);
});

test("a wrong amount is refused, and the correct payment still works afterwards", async () => {
  const { customer, order, pay } = await scenario();
  const short = await pay({ amount: order.total - 0.01 });
  assert.equal(short.status, 422);
  assert.equal(short.body.error.code, "AMOUNT_MISMATCH");
  assert.equal(await paymentStatus(order.id, customer.token), "PENDING");
  assert.equal((await pay()).status, 200);
  assert.equal(await paymentStatus(order.id, customer.token), "PAID");
});

test("a payment that arrives after cancellation is marked for refund", async () => {
  const { customer, order, setStatus, pay } = await scenario();
  await setStatus(customer.token, "CANCELLED");
  assert.equal((await pay()).status, 200);
  assert.equal(await paymentStatus(order.id, customer.token), "REFUND_DUE");
});

test("a second payment for a paid order is recorded but changes nothing", async () => {
  const { customer, order, pay } = await scenario();
  await pay();
  assert.equal((await pay()).status, 200);
  assert.equal(await paymentStatus(order.id, customer.token), "PAID");
  assert.equal(await eventCount(order.id), 2);
});

test("other event types are acknowledged, and malformed ones get a 4xx", async () => {
  const { customer, order, pay } = await scenario();
  assert.equal((await pay({ type: "payment.failed" })).body.ignored, true);
  assert.equal(await paymentStatus(order.id, customer.token), "PENDING");
  assert.equal((await sendWebhook("{nope")).status, 400);
  assert.equal((await sendWebhook("[]")).status, 400);
  assert.equal((await sendWebhook(paymentEvent("not-a-uuid", 10))).status, 400);
  assert.equal((await sendWebhook(paymentEvent(randomUUID(), 10))).status, 404);
});
