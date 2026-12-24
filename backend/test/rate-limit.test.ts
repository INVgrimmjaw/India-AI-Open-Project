import assert from "node:assert/strict";
import { test } from "node:test";
import { createRateLimiter, RATE_RULES } from "../src/http/rate-limit.ts";
import { startApp } from "./helpers.ts";

const { call, scenario } = await startApp({ rateLimitEnabled: true });

test("a bucket allows its capacity at once, then refills evenly over time", () => {
  let now = 0;
  const limiter = createRateLimiter(true, () => now);
  const rule = { name: "t", capacity: 3, perSeconds: 3 };
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.take(rule, "k").ok, true);
  assert.deepEqual(limiter.take(rule, "k"), { ok: false, retryAfterS: 1 });
  assert.equal(limiter.take(rule, "other").ok, true, "each key has its own bucket");
  now += 1000;
  assert.equal(limiter.take(rule, "k").ok, true, "one second refills one request");
  assert.equal(limiter.take(rule, "k").ok, false);
  limiter.stop();
});

test("the flood guard leaves room for the evaluation's load: 300 orders and their reads from one account", () => {
  const limiter = createRateLimiter(true, () => 0);
  let allowed = 0;
  for (let i = 0; i < 1000; i += 1) if (limiter.take(RATE_RULES.api, "customer").ok) allowed += 1;
  assert.equal(allowed, RATE_RULES.api.capacity);
  assert.ok(RATE_RULES.api.capacity / RATE_RULES.api.perSeconds >= 100, "at least 100 requests a second sustained");
  limiter.stop();
});

test("guessing one account's password is stopped after 20 tries, with Retry-After and the usual error format", async () => {
  const email = `guess-${Date.now()}@example.com`;
  const created = await call("POST", "/api/auth/register", undefined, {
    role: "customer",
    name: "Guessed",
    email,
    password: "correct-horse",
  });
  assert.equal(created.status, 201);

  // The bucket refills one try every 15 seconds, and password hashing is slow when the whole suite runs
  // at once, so a slow run may get a try or two back. Never fewer than 20, though.
  let tries = 0;
  for (;;) {
    tries += 1;
    const attempt = await call("POST", "/api/auth/login", undefined, { email, password: `wrong-${tries}-password` });
    if (attempt.status === 429) break;
    assert.equal(attempt.status, 401);
    assert.ok(tries <= 24, "still not limited after 24 tries");
  }
  assert.ok(tries > 20, `limited after ${tries - 1} tries`);
  // Even the right password is refused now: the limit applies before the password is checked.
  const blocked = await call("POST", "/api/auth/login", undefined, { email, password: "correct-horse" });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, "RATE_LIMITED");
  assert.equal(blocked.body.error.details.limit, "login_email");
  assert.ok(Number(blocked.headers["retry-after"]) >= 1);
  assert.ok(blocked.body.request_id);

  // The limit is per account: another email from the same address still logs in.
  const other = `other-${Date.now()}@example.com`;
  await call("POST", "/api/auth/register", undefined, { role: "customer", name: "Other", email: other, password: "pass-word-1" });
  assert.equal((await call("POST", "/api/auth/login", undefined, { email: other, password: "pass-word-1" })).status, 200);
});

test("support questions are limited per account, to protect the AI budget", async () => {
  const { customer, order } = await scenario();
  const ask = () => call("POST", "/api/support/ask", customer.token, { question: "Where is my order?", order_id: order.id });
  for (let i = 0; i < RATE_RULES.support.capacity; i += 1) assert.equal((await ask()).status, 200);
  const blocked = await ask();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.details.limit, "support");
  // Other endpoints are not affected.
  assert.equal((await call("GET", `/api/orders/${order.id}`, customer.token)).status, 200);
});
