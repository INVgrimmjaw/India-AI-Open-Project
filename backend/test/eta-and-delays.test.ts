// ETA, delay reasons and the support answer check: pure functions, no database.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrderStatus } from "../src/modules/orders/state-machine.ts";
import { classifyDelay } from "../src/modules/support/delays.ts";
import { checkGrounding, rulesText } from "../src/modules/support/service.ts";
import { distanceM, estimate, promiseDelayS, travelS } from "../src/modules/tracking/eta.ts";
import type { OrderFacts } from "../src/modules/tracking/facts.ts";
import { replay } from "../src/modules/tracking/replay.ts";

const PICKUP = { lat: 12.97, lng: 77.59 };
// One degree of latitude on the 6371 km sphere the model uses.
const north = (metres: number) => ({ lat: PICKUP.lat + metres / 111_195, lng: PICKUP.lng });
const DROP = north(3000);
const T0 = new Date("2026-12-23T12:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function facts(overrides: Partial<OrderFacts> = {}): OrderFacts {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    status: "PLACED",
    payment_status: "PENDING",
    total_paise: 25_000,
    customer_id: "customer",
    restaurant_id: "restaurant",
    rider_id: null,
    pickup: PICKUP,
    drop: { ...DROP, address: null },
    created_at: T0,
    promised_at: new Date(T0.getTime() + promiseDelayS(PICKUP, DROP) * 1000),
    rider_location: null,
    rider_seen_at: null,
    paid_at: null,
    accepted_at: null,
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    no_rider_waits: 0,
    offers_missed: 0,
    assigned_distance_m: null,
    last_event_id: 0,
    ...overrides,
  };
}

/** An order that has gone through each step on time, up to `status`. */
function onTime(status: OrderStatus, overrides: Partial<OrderFacts> = {}): OrderFacts {
  const steps: Partial<OrderFacts> = { payment_status: "PAID", paid_at: at(0.5) };
  if (status !== "PLACED") Object.assign(steps, { accepted_at: at(1) });
  if (["READY", "PICKED_UP", "DELIVERED"].includes(status)) Object.assign(steps, { ready_at: at(16) });
  if (["PICKED_UP", "DELIVERED"].includes(status)) {
    Object.assign(steps, { rider_id: "rider", assigned_at: at(16.5), assigned_distance_m: 500, picked_up_at: at(20) });
  }
  if (status === "DELIVERED") Object.assign(steps, { delivered_at: at(31) });
  return facts({ status, ...steps, ...overrides });
}

const near = (actual: number, expected: number, within: number) =>
  assert.ok(Math.abs(actual - expected) <= within, `${actual} is not within ${within} of ${expected}`);

test("distances and riding times follow the model: 3 km at 20 km/h on roads 30% longer", () => {
  near(distanceM(PICKUP, DROP), 3000, 2);
  near(travelS(PICKUP, DROP), (3000 * 1.3) / (20_000 / 3600), 1);
});

test("the promised time is the first estimate, made when the order is placed", () => {
  const first = estimate(facts(), T0);
  assert.equal(first.arrives_at!.getTime(), facts().promised_at.getTime());
  assert.equal(first.stage, "AWAITING_PAYMENT");
  assert.equal(estimate(facts({ payment_status: "PAID" }), T0).stage, "AWAITING_RESTAURANT");
});

test("the ETA follows the order through each stage", () => {
  const now = at(18);
  const ride = travelS(PICKUP, DROP) * 1000;

  const preparing = estimate(facts({ status: "ACCEPTED", payment_status: "PAID", accepted_at: at(2) }), at(5));
  assert.equal(preparing.stage, "PREPARING");
  near(preparing.arrives_at!.getTime(), at(2 + 15 + 5).getTime() + ride, 1);

  const finding = estimate(onTime("READY"), now);
  assert.equal(finding.stage, "FINDING_RIDER");
  near(finding.arrives_at!.getTime(), now.getTime() + 5 * 60_000 + ride, 1);

  const collecting = estimate(onTime("READY", { rider_id: "rider", rider_location: north(-1000) }), now);
  assert.equal(collecting.stage, "TO_RESTAURANT");
  near(collecting.distance_m!, 4000, 5);

  const halfway = estimate(onTime("PICKED_UP", { rider_location: north(1500) }), now);
  const nearly = estimate(onTime("PICKED_UP", { rider_location: north(2700) }), now);
  assert.equal(halfway.stage, "TO_CUSTOMER");
  near(halfway.distance_m!, 1500, 3);
  assert.ok(nearly.seconds! < halfway.seconds!, "the ETA falls as the rider nears");

  const delivered = estimate(onTime("DELIVERED"), at(35));
  assert.deepEqual([delivered.stage, delivered.seconds, delivered.arrives_at], ["DELIVERED", 0, at(31)]);
  assert.equal(estimate(facts({ status: "CANCELLED" }), now).arrives_at, null);
});

test("an order on schedule is not late and has no delay reasons", () => {
  for (const [status, now] of [
    ["ACCEPTED", 10],
    ["READY", 16.5],
    ["PICKED_UP", 25],
  ] as const) {
    const report = classifyDelay(onTime(status, { rider_seen_at: at(now) }), at(now), 60);
    assert.deepEqual([report.is_late, report.reasons], [false, []], status);
  }
});

test("a slow kitchen is the reason, sized by how long it ran over", () => {
  const report = classifyDelay(onTime("ACCEPTED"), at(27), 60);
  assert.equal(report.is_late, true);
  assert.equal(report.primary_reason, "KITCHEN_DELAY");
  assert.equal(report.reasons[0]!.minutes, 11); // 26 minutes in the kitchen against 15
  assert.match(report.reasons[0]!.detail, /is taking 11 minutes longer/);
});

test("no free rider, riders not taking the offer, and a slow worker are told apart", () => {
  const waiting = (extra: Partial<OrderFacts>) => classifyDelay(onTime("READY", extra), at(30), 60);
  const both = waiting({ no_rider_waits: 1, offers_missed: 2 });
  assert.deepEqual(
    both.reasons.map((reason) => reason.code),
    ["NO_RIDER_AVAILABLE", "OFFERS_NOT_ACCEPTED"],
  );
  assert.equal(both.primary_reason, "NO_RIDER_AVAILABLE");
  assert.match(both.reasons[1]!.detail, /2 riders did not take/);
  assert.deepEqual(
    waiting({}).reasons.map((reason) => reason.code),
    ["DISPATCH_SLOW"],
  );
});

test("a rider whose app goes quiet is flagged, and so is a slow ride", () => {
  const quiet = classifyDelay(onTime("PICKED_UP", { rider_seen_at: at(22) }), at(25), 60);
  assert.ok(quiet.reasons.some((reason) => reason.code === "RIDER_OFFLINE" && reason.minutes === 3));
  const slow = classifyDelay(onTime("PICKED_UP", { rider_seen_at: at(45) }), at(45), 60);
  assert.equal(slow.primary_reason, "DELIVERY_SLOW");
});

test("a cancelled order is never late", () => {
  const report = classifyDelay(facts({ status: "CANCELLED" }), at(120), 60);
  assert.deepEqual([report.is_late, report.minutes_late, report.reasons], [false, 0, []]);
});

const tools = (order: OrderFacts | null, listed: number | null = null) => ({
  seen: new Map(order ? [[order.id, order]] : []),
  listedOrders: () => listed,
});

test("the answer check rejects statuses and lateness the data does not support", () => {
  const ready = onTime("READY");
  const now = at(17);
  const check = (answer: string, order: OrderFacts = ready) => {
    const result = checkGrounding(answer, tools(order), order.id, now, 60);
    return result.ok ? "ok" : result.reason;
  };
  assert.equal(check("Your food is ready and we are finding a rider."), "ok");
  assert.equal(check("It has not been picked up yet; a rider is being found."), "ok");
  assert.equal(check("It hasn't been delivered yet, but it will be delivered soon."), "ok");
  assert.equal(check("It's been delivered."), "UNSUPPORTED_STATUS_CLAIM");
  assert.equal(check("Good news, your order has been delivered!"), "UNSUPPORTED_STATUS_CLAIM");
  assert.equal(check("Your order is out for delivery."), "UNSUPPORTED_STATUS_CLAIM");
  assert.equal(check("The restaurant is preparing your food."), "UNSUPPORTED_STATUS_CLAIM");
  assert.equal(check("Your order was cancelled."), "UNSUPPORTED_STATUS_CLAIM");
  assert.equal(check("Your order is running about 10 minutes late."), "UNSUPPORTED_LATENESS_CLAIM");
  assert.equal(check("Your order is on time."), "ok");
  assert.equal(check("See order 22222222-2222-4222-8222-222222222222."), "UNKNOWN_ORDER_ID");
  // The model must have read the order the caller asked about.
  const unchecked = checkGrounding("Your food is ready.", tools(null), ready.id, now, 60);
  assert.deepEqual(unchecked, { ok: false, reason: "ORDER_NOT_CHECKED" });
  // "You have no orders" is fine only if the list really came back empty.
  assert.equal(checkGrounding("You have no orders.", tools(null, 0), undefined, now, 60).ok, true);
  assert.equal(checkGrounding("You have no orders.", tools(null, null), undefined, now, 60).ok, false);
});

test("every rules answer passes the same check, for every status and both kinds of question", () => {
  const cases: [string, OrderFacts, Date][] = [
    ["unpaid", facts(), at(1)],
    ["paid", onTime("PLACED"), at(1)],
    ["accepted", onTime("ACCEPTED"), at(5)],
    ["accepted late", onTime("ACCEPTED"), at(40)],
    ["ready", onTime("READY"), at(16.5)],
    ["ready late", onTime("READY", { no_rider_waits: 1 }), at(40)],
    ["collecting", onTime("READY", { rider_id: "rider", rider_location: north(-800), rider_seen_at: at(17) }), at(17)],
    ["riding", onTime("PICKED_UP", { rider_location: north(1500), rider_seen_at: at(25) }), at(25)],
    ["delivered", onTime("DELIVERED"), at(40)],
    ["delivered late", onTime("DELIVERED", { delivered_at: at(60) }), at(61)],
    ["cancelled", facts({ status: "CANCELLED", payment_status: "REFUND_DUE" }), at(5)],
  ];
  for (const [name, order, now] of cases) {
    for (const askedAboutDelay of [false, true]) {
      const text = rulesText(order, classifyDelay(order, now, 60), askedAboutDelay, now);
      const result = checkGrounding(text, tools(order), order.id, now, 60);
      assert.equal(result.ok, true, `${name}${askedAboutDelay ? " (why late)" : ""}: "${text}"`);
    }
  }
});

test("replaying history gives one state per visible change, in commit order", () => {
  const step = (id: number, type: string, to_status: OrderStatus | null = null, rider_id: string | null = null) => ({
    id,
    type,
    to_status,
    rider_id,
    created_at: at(id),
  });
  const states = replay(facts(), [
    step(2, "PAYMENT_PAID"),
    step(3, "STATUS_CHANGED", "ACCEPTED"),
    step(4, "STATUS_CHANGED", "READY"),
    step(5, "OFFER_SENT"),
    step(6, "OFFER_EXPIRED"),
    step(7, "RIDER_ASSIGNED", null, "rider-1"),
  ]);
  assert.deepEqual(
    states.map((state) => [state.last_event_id, state.status, state.payment_status, state.rider_id]),
    [
      [2, "PLACED", "PAID", null],
      [3, "ACCEPTED", "PAID", null],
      [4, "READY", "PAID", null],
      [7, "READY", "PAID", "rider-1"],
    ],
  );
  // Each state carries the times up to its own step only, so its ETA is the one a client saw then.
  assert.deepEqual([states[1]!.accepted_at, states[1]!.ready_at], [at(3), null]);
  assert.equal(estimate(states[1]!, at(3)).stage, "PREPARING");
});
