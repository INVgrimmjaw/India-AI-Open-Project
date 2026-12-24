import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, runSimulation } from "../scripts/simulate.ts";
import { nextPoint, startApp, WEBHOOK_SECRET } from "./helpers.ts";

const { listen, dispatcher } = await startApp();

test("the simulator drives orders and moving riders over HTTP, and its checks pass", async () => {
  const baseUrl = await listen();
  dispatcher.start();
  const lines: string[] = [];
  const { ok, report } = await runSimulation({
    ...DEFAULTS,
    baseUrl,
    near: nextPoint(),
    orders: 24,
    riders: 10,
    restaurants: 3,
    customers: 4,
    orderWindowS: 2,
    prepS: 0.2,
    speedKmh: 40_000,
    pingEveryS: 0.5,
    tickMs: 100,
    timeoutS: 60,
    webhookSecret: WEBHOOK_SECRET,
    log: (line) => lines.push(line),
  });
  assert.equal(report.delivered, 24, JSON.stringify(report));
  assert.equal(report.double_assigned, 0);
  assert.equal(report.accepted_by_two_riders, 0);
  assert.equal(report.over_capacity_riders, 0);
  assert.deepEqual(report.final_status, { DELIVERED: 24 });
  assert.ok(ok);
});

test("without a webhook secret the simulator pays through mock checkout", async () => {
  const baseUrl = await listen();
  const { ok, report } = await runSimulation({
    ...DEFAULTS,
    baseUrl,
    near: nextPoint(),
    orders: 4,
    riders: 2,
    restaurants: 1,
    customers: 1,
    orderWindowS: 0.5,
    prepS: 0.1,
    speedKmh: 40_000,
    pingEveryS: 0.5,
    tickMs: 100,
    timeoutS: 30,
    log: () => {},
  });
  assert.ok(ok, JSON.stringify(report));
  assert.equal(report.http_errors["POST /api/payments/mock-checkout 404 NOT_FOUND"], undefined);
});
