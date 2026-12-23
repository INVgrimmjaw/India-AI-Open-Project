// Delay reasons for ops and for "why is it late?". Each step of an order has an expected duration
// in the ETA model. A step that ran over is a reason, sized by how many minutes it ran over. These
// are fixed rules rather than a model, so every reason traces back to timestamps in the history.
import { ETA_MODEL, estimate, travelForMetresS, travelS } from "../tracking/eta.ts";
import type { OrderFacts } from "../tracking/facts.ts";
import { minutesLate, riderOnline } from "../tracking/view.ts";

export const DELAY_CODES = [
  "PAYMENT_PENDING",
  "RESTAURANT_SLOW_TO_ACCEPT",
  "KITCHEN_DELAY",
  "NO_RIDER_AVAILABLE",
  "OFFERS_NOT_ACCEPTED",
  "DISPATCH_SLOW",
  "PICKUP_SLOW",
  "RIDER_OFFLINE",
  "DELIVERY_SLOW",
] as const;
export type DelayCode = (typeof DELAY_CODES)[number];

export interface DelayReason {
  code: DelayCode;
  /** Minutes this step ran over what the ETA model expects. */
  minutes: number;
  detail: string;
}

export interface DelayReport {
  is_late: boolean;
  minutes_late: number;
  promised_at: string;
  expected_at: string | null;
  primary_reason: DelayCode | null;
  reasons: DelayReason[];
}

/** A step must run more than this far over before it counts as a reason. */
const GRACE_S = 60;
/** A rider is expected to be assigned within this long of the food being ready. */
const ASSIGN_S = 60;

const toMinutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function classifyDelay(facts: OrderFacts, now: Date, offlineAfterS: number): DelayReport {
  const nowMs = now.getTime();
  const eta = estimate(facts, now);
  const late = facts.status === "CANCELLED" ? 0 : minutesLate(facts, eta.arrives_at);
  const reasons: DelayReason[] = [];
  const add = (code: DelayCode, extraMs: number, detail: (m: string) => string) => {
    const m = toMinutes(extraMs);
    reasons.push({ code, minutes: m, detail: detail(count(m, "minute")) });
  };

  /** How long a step took, or has taken so far if it is still going on. Null if it never ran. */
  const span = (start: Date | null, end: Date | null, ongoing: boolean): number | null => {
    if (!start) return null;
    if (end) return end.getTime() - start.getTime();
    return ongoing ? nowMs - start.getTime() : null;
  };
  /** How far a step ran over its expected time, or 0 if it is within the grace period. */
  const over = (tookMs: number | null, expectedS: number): number => {
    if (tookMs === null) return 0;
    const extraMs = tookMs - expectedS * 1000;
    return extraMs > GRACE_S * 1000 ? extraMs : 0;
  };

  if (facts.status !== "CANCELLED") {
    // Payment.
    if (facts.status === "PLACED" && facts.payment_status === "PENDING") {
      const waitedMs = nowMs - facts.created_at.getTime();
      const extra = over(waitedMs, ETA_MODEL.acceptS);
      if (extra)
        add(
          "PAYMENT_PENDING",
          extra,
          () => `The payment has not gone through after ${count(toMinutes(waitedMs), "minute")}.`,
        );
    }

    // The restaurant accepting.
    const accepting = facts.status === "PLACED" && facts.payment_status === "PAID";
    const acceptExtra = over(span(facts.paid_at, facts.accepted_at, accepting), ETA_MODEL.acceptS);
    if (acceptExtra) {
      add("RESTAURANT_SLOW_TO_ACCEPT", acceptExtra, (m) =>
        accepting
          ? `The restaurant has not accepted the order yet, ${m} past the usual time.`
          : `The restaurant took ${m} longer than usual to accept the order.`,
      );
    }

    // The kitchen.
    const cooking = facts.status === "ACCEPTED";
    const kitchenExtra = over(span(facts.accepted_at, facts.ready_at, cooking), ETA_MODEL.prepS);
    if (kitchenExtra) {
      add(
        "KITCHEN_DELAY",
        kitchenExtra,
        (m) => `The kitchen ${cooking ? "is taking" : "took"} ${m} longer than usual.`,
      );
    }

    // Finding a rider.
    const finding = facts.status === "READY" && !facts.rider_id;
    const dispatchExtra = over(span(facts.ready_at, facts.assigned_at, finding), ASSIGN_S);
    if (dispatchExtra) {
      if (facts.no_rider_waits > 0) {
        add("NO_RIDER_AVAILABLE", dispatchExtra, (m) => `No rider was free near the restaurant, which added ${m}.`);
      }
      if (facts.offers_missed > 0) {
        add(
          "OFFERS_NOT_ACCEPTED",
          dispatchExtra,
          () => `${count(facts.offers_missed, "rider")} did not take the order in time.`,
        );
      }
      if (facts.no_rider_waits === 0 && facts.offers_missed === 0) {
        add("DISPATCH_SLOW", dispatchExtra, (m) => `Assigning a rider took ${m} longer than usual.`);
      }
    }

    // The rider reaching the restaurant.
    if (facts.assigned_at) {
      const reachS =
        (facts.assigned_distance_m === null ? ETA_MODEL.dispatchS : travelForMetresS(facts.assigned_distance_m)) +
        ETA_MODEL.handoverS;
      const collecting = facts.status === "READY";
      const pickupExtra = over(span(facts.assigned_at, facts.picked_up_at, collecting), reachS);
      if (pickupExtra) {
        add(
          "PICKUP_SLOW",
          pickupExtra,
          (m) => `The rider ${collecting ? "is taking" : "took"} ${m} longer than expected to collect the food.`,
        );
      }
    }

    // The rider's app gone quiet.
    const onTheJob = facts.rider_id !== null && (facts.status === "READY" || facts.status === "PICKED_UP");
    if (onTheJob && !riderOnline(facts, now, offlineAfterS)) {
      const silentMs = facts.rider_seen_at ? nowMs - facts.rider_seen_at.getTime() : 60_000;
      add("RIDER_OFFLINE", silentMs, (m) =>
        facts.rider_seen_at
          ? `The rider's app has sent no location for ${m}.`
          : "The rider's app has not sent a location yet.",
      );
    }

    // The ride to the customer.
    const riding = facts.status === "PICKED_UP";
    const rideExtra = over(span(facts.picked_up_at, facts.delivered_at, riding), travelS(facts.pickup, facts.drop));
    if (rideExtra) {
      add(
        "DELIVERY_SLOW",
        rideExtra,
        (m) => `The ride to the customer ${riding ? "is taking" : "took"} ${m} longer than expected.`,
      );
    }
  }

  const primary = reasons.reduce<DelayReason | null>(
    (top, reason) => (!top || reason.minutes > top.minutes ? reason : top),
    null,
  );
  return {
    is_late: late > 0,
    minutes_late: late,
    promised_at: facts.promised_at.toISOString(),
    expected_at: eta.arrives_at?.toISOString() ?? null,
    primary_reason: primary?.code ?? null,
    reasons,
  };
}
