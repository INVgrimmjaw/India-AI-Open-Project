import { toRupees } from "../orders/money.ts";
import { estimate } from "./eta.ts";
import type { OrderFacts } from "./facts.ts";

export type TrackingEventType = "snapshot" | "status" | "location" | "eta";

/** True while the rider's last ping is recent enough. */
export function riderOnline(facts: OrderFacts, now: Date, offlineAfterS: number): boolean {
  return facts.rider_seen_at !== null && now.getTime() - facts.rider_seen_at.getTime() < offlineAfterS * 1000;
}

/** Minutes the expected arrival is past the promised time, or 0 if it is on time. */
export function minutesLate(facts: OrderFacts, arrivesAt: Date | null): number {
  if (!arrivesAt) return 0;
  return Math.max(0, Math.round((arrivesAt.getTime() - facts.promised_at.getTime()) / 60_000));
}

/** What a tracking client sees. Every event carries the whole picture, so a client never has to merge. */
export function trackingView(facts: OrderFacts, now: Date, offlineAfterS: number) {
  const eta = estimate(facts, now);
  const late = minutesLate(facts, eta.arrives_at);
  return {
    order_id: facts.id,
    status: facts.status,
    payment_status: facts.payment_status,
    total: toRupees(facts.total_paise),
    rider: facts.rider_id
      ? {
          id: facts.rider_id,
          location: facts.rider_location,
          last_seen_at: facts.rider_seen_at?.toISOString() ?? null,
          online: riderOnline(facts, now, offlineAfterS),
        }
      : null,
    pickup: facts.pickup,
    drop: facts.drop,
    eta: {
      stage: eta.stage,
      arrives_at: eta.arrives_at?.toISOString() ?? null,
      seconds: eta.seconds,
      distance_m: eta.distance_m,
    },
    promised_at: facts.promised_at.toISOString(),
    late: late > 0,
    minutes_late: late,
    sent_at: now.toISOString(),
  };
}

export type TrackingView = ReturnType<typeof trackingView>;
export type TrackingEvent = TrackingView & { type: TrackingEventType };
