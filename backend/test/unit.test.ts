// Rules that need no database: money, state machine, webhook signature, configuration.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import type { Role } from "../src/http/auth.ts";
import { toPaise } from "../src/modules/orders/money.ts";
import { assertTransition, ORDER_STATUSES, type OrderState } from "../src/modules/orders/state-machine.ts";
import { signPayload, verifySignature } from "../src/modules/payments/signature.ts";

const hasCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

const paidOrder = (status: OrderState["status"]): OrderState => ({
  status,
  payment_status: "PAID",
  customer_id: "customer",
  restaurant_id: "restaurant",
  rider_id: "rider",
});

test("toPaise is exact for prices that floating point cannot represent", () => {
  assert.equal(toPaise(19.99), 1999);
  assert.equal(toPaise(1.15), 115);
  assert.equal(toPaise(99999.99), 9999999);
  assert.throws(() => toPaise(1.005), hasCode("VALIDATION_ERROR"));
});

test("every status change is legal only for the listed roles, for all 36 pairs and 4 roles", () => {
  // Written out separately from the TRANSITIONS table, so that a mistake there fails this test.
  const legal: Record<string, Role[]> = {
    "PLACED>ACCEPTED": ["restaurant", "admin"],
    "PLACED>CANCELLED": ["customer", "restaurant", "admin"],
    "ACCEPTED>READY": ["restaurant", "admin"],
    "ACCEPTED>CANCELLED": ["restaurant", "admin"],
    "READY>PICKED_UP": ["rider", "admin"],
    "READY>CANCELLED": ["admin"],
    "PICKED_UP>DELIVERED": ["rider", "admin"],
  };
  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      const roles = legal[`${from}>${to}`];
      for (const role of ["customer", "restaurant", "rider", "admin"] as const) {
        const attempt = () => assertTransition(paidOrder(from), to, { id: role, role });
        if (!roles) assert.throws(attempt, hasCode("INVALID_TRANSITION"), `${from} > ${to} as ${role}`);
        else if (!roles.includes(role)) assert.throws(attempt, hasCode("FORBIDDEN"), `${from} > ${to} as ${role}`);
        else assert.doesNotThrow(attempt, `${from} > ${to} as ${role}`);
      }
    }
  }
});

test("accepting needs a payment and pickup needs a rider, even for an admin", () => {
  const admin = { id: "admin", role: "admin" } as const;
  const unpaid: OrderState = { ...paidOrder("PLACED"), payment_status: "PENDING" };
  assert.throws(() => assertTransition(unpaid, "ACCEPTED", admin), hasCode("PAYMENT_REQUIRED"));
  const unassigned: OrderState = { ...paidOrder("READY"), rider_id: null };
  assert.throws(() => assertTransition(unassigned, "PICKED_UP", admin), hasCode("NO_RIDER_ASSIGNED"));
});

test("a signature is valid only for the same body, secret and time window", () => {
  const body = '{"id":"evt_1"}';
  const raw = Buffer.from(body);
  const header = signPayload("secret", body, 1_000_000);

  assert.doesNotThrow(() => verifySignature(header, raw, "secret", 1_000_000));
  assert.doesNotThrow(() => verifySignature(header, raw, "secret", 1_000_300));
  assert.throws(() => verifySignature(header, raw, "secret", 1_000_301), hasCode("SIGNATURE_EXPIRED"));
  assert.throws(() => verifySignature(header, raw, "secret", 999_699), hasCode("SIGNATURE_EXPIRED"));
  assert.throws(() => verifySignature(header, raw, "other", 1_000_000), hasCode("INVALID_SIGNATURE"));
  assert.throws(() => verifySignature(header, Buffer.from(`${body} `), "secret", 1_000_000), hasCode("INVALID_SIGNATURE"));
  // Moving the timestamp forward to dodge the time window breaks the signature.
  const moved = header.replace("t=1000000", "t=1000600");
  assert.throws(() => verifySignature(moved, raw, "secret", 1_000_600), hasCode("INVALID_SIGNATURE"));
  for (const bad of [undefined, "", "v1=abc", "t=1,v1=", `t=x,v1=${"a".repeat(64)}`]) {
    assert.throws(() => verifySignature(bad, raw, "secret", 1_000_000), hasCode("INVALID_SIGNATURE"));
  }
});

test("the signature matches the formula in the brief, computed by hand", async () => {
  const { createHmac } = await import("node:crypto");
  const body = '{"id":"evt_1","type":"payment.succeeded"}';
  const expected = createHmac("sha256", "s3cret").update(`1700000000.${body}`).digest("hex");
  assert.equal(signPayload("s3cret", body, 1_700_000_000), `t=1700000000,v1=${expected}`);
});

test("the app refuses to start with missing or weak settings, and the eval hook is off by default", () => {
  const env = { DATABASE_URL: "postgres://x", JWT_SECRET: "x".repeat(32), PAYMENT_WEBHOOK_SECRET: "s" };
  assert.equal(loadConfig(env).evalHooksEnabled, false);
  assert.throws(() => loadConfig({ ...env, JWT_SECRET: "short" }), /at least 32/);
  assert.throws(() => loadConfig({ ...env, PAYMENT_WEBHOOK_SECRET: "" }), /PAYMENT_WEBHOOK_SECRET/);
});

test("without a Groq key support runs on rules, a short seed password is refused, and sizes must be whole", () => {
  const env = { DATABASE_URL: "postgres://x", JWT_SECRET: "x".repeat(32), PAYMENT_WEBHOOK_SECRET: "s" };
  const config = loadConfig(env);
  assert.equal(config.groq.apiKey, undefined);
  assert.equal(config.groq.model, "openai/gpt-oss-120b");
  assert.equal(config.groq.baseUrl, "https://api.groq.com/openai/v1");
  assert.equal(config.seedPassword, undefined);
  assert.equal(config.databasePoolSize, 10);
  assert.equal(config.trackingPollMs, 1000);

  const set = loadConfig({ ...env, GROQ_API_KEY: "k", GROQ_BASE_URL: "http://localhost:9/v1//", SEED_PASSWORD: "longenough" });
  assert.equal(set.groq.apiKey, "k");
  assert.equal(set.groq.baseUrl, "http://localhost:9/v1");
  assert.equal(set.seedPassword, "longenough");

  assert.throws(() => loadConfig({ ...env, SEED_PASSWORD: "short" }), /SEED_PASSWORD/);
  assert.throws(() => loadConfig({ ...env, DATABASE_POOL_SIZE: "2.5" }), /DATABASE_POOL_SIZE/);
  assert.throws(() => loadConfig({ ...env, TRACKING_POLL_MS: "-1" }), /TRACKING_POLL_MS/);
});
