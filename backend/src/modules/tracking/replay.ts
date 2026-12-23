import type { OrderStatus } from "../orders/state-machine.ts";
import type { OrderFacts } from "./facts.ts";

/** One row of an order's history, as the tracking hub reads it. */
export interface HistoryStep {
  id: number;
  type: string;
  to_status: OrderStatus | null;
  created_at: Date;
  rider_id: string | null;
}

/** Applies one history entry. Returns undefined if it changes nothing a tracking client sees. */
function apply(state: OrderFacts, step: HistoryStep): OrderFacts | undefined {
  const at = step.created_at;
  switch (step.type) {
    case "STATUS_CHANGED":
      switch (step.to_status) {
        case "ACCEPTED":
          return { ...state, status: "ACCEPTED", accepted_at: at };
        case "READY":
          return { ...state, status: "READY", ready_at: at };
        case "PICKED_UP":
          return { ...state, status: "PICKED_UP", picked_up_at: at };
        case "DELIVERED":
          return { ...state, status: "DELIVERED", delivered_at: at };
        case "CANCELLED":
          return { ...state, status: "CANCELLED", cancelled_at: at };
        default:
          return undefined;
      }
    case "PAYMENT_PAID":
      return { ...state, payment_status: "PAID", paid_at: at };
    case "PAYMENT_REFUND_DUE":
      return { ...state, payment_status: "REFUND_DUE" };
    case "RIDER_ASSIGNED":
      return step.rider_id ? { ...state, rider_id: step.rider_id, assigned_at: at } : undefined;
    default:
      return undefined;
  }
}

/**
 * The order as a client would have seen it after each history entry that changed what they see,
 * oldest first. Several changes can land between two reads; replaying them means a stream still
 * gets one event per change, in the order they were committed.
 */
export function replay(start: OrderFacts, steps: HistoryStep[]): OrderFacts[] {
  const states: OrderFacts[] = [];
  let state = start;
  for (const step of steps) {
    const next = apply(state, step);
    if (!next) continue;
    state = { ...next, last_event_id: step.id };
    states.push(state);
  }
  return states;
}
