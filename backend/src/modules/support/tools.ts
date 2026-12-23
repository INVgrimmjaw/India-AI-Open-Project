// The tools the support assistant can call. They are the only way it sees order data, and each one
// checks that the caller may see the order, so a question cannot reach someone else's order.
import type { Pool } from "../../db/pool.ts";
import type { Actor } from "../../http/auth.ts";
import { toRupees } from "../orders/money.ts";
import { listOrders } from "../orders/service.ts";
import { canAccess } from "../orders/state-machine.ts";
import { distanceM, estimate } from "../tracking/eta.ts";
import { loadFacts, type OrderFacts } from "../tracking/facts.ts";
import { riderOnline } from "../tracking/view.ts";
import { classifyDelay } from "./delays.ts";

const orderIdParameter = {
  type: "object",
  properties: { order_id: { type: "string", description: "The order's id, a UUID." } },
  required: ["order_id"],
  additionalProperties: false,
};

/** In the OpenAI-compatible format that Groq takes. */
export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_my_orders",
      description:
        "The caller's five most recent orders, newest first, with their current status. Use it when the caller has not said which order they mean.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_order_status",
      description:
        "One order's live status from the database: the status and what it means, the rider, the ETA, the promised delivery time and the timeline so far.",
      parameters: orderIdParameter,
    },
  },
  {
    type: "function",
    function: {
      name: "get_delay_reasons",
      description:
        "Whether an order is late against the time promised when it was placed, by how many minutes, and which steps caused the delay.",
      parameters: orderIdParameter,
    },
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]["function"]["name"];

export interface ToolCallRecord {
  name: string;
  arguments: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Plain words for each status, so the assistant does not have to interpret the codes. */
export function statusMeaning(facts: OrderFacts): string {
  switch (facts.status) {
    case "PLACED":
      return facts.payment_status === "PAID"
        ? "Placed and paid. Waiting for the restaurant to accept it."
        : "Placed. The payment has not gone through yet.";
    case "ACCEPTED":
      return "The restaurant accepted the order and is preparing the food.";
    case "READY":
      return facts.rider_id
        ? "The food is ready and a rider is on the way to the restaurant to collect it."
        : "The food is ready. A rider is being found.";
    case "PICKED_UP":
      return "The rider has collected the food and is riding to the customer.";
    case "DELIVERED":
      return "Delivered.";
    case "CANCELLED":
      return facts.payment_status === "REFUND_DUE" ? "Cancelled. The payment will be refunded." : "Cancelled.";
  }
}

export function orderStatusResult(facts: OrderFacts, now: Date, offlineAfterS: number) {
  const eta = estimate(facts, now);
  const timeline = (
    [
      ["PLACED", facts.created_at],
      ["PAID", facts.paid_at],
      ["ACCEPTED", facts.accepted_at],
      ["READY", facts.ready_at],
      ["RIDER_ASSIGNED", facts.assigned_at],
      ["PICKED_UP", facts.picked_up_at],
      ["DELIVERED", facts.delivered_at],
      ["CANCELLED", facts.cancelled_at],
    ] as const
  )
    .filter(([, at]) => at !== null)
    .map(([step, at]) => ({ step, at: at!.toISOString() }));
  return {
    order_id: facts.id,
    status: facts.status,
    status_meaning: statusMeaning(facts),
    payment_status: facts.payment_status,
    total: toRupees(facts.total_paise),
    placed_at: facts.created_at.toISOString(),
    promised_at: facts.promised_at.toISOString(),
    eta: {
      stage: eta.stage,
      expected_at: eta.arrives_at?.toISOString() ?? null,
      minutes_away: eta.seconds === null ? null : Math.round(eta.seconds / 60),
    },
    rider: facts.rider_id
      ? {
          assigned: true,
          online: riderOnline(facts, now, offlineAfterS),
          seconds_since_last_location: facts.rider_seen_at
            ? Math.round((now.getTime() - facts.rider_seen_at.getTime()) / 1000)
            : null,
          km_from_customer: facts.rider_location
            ? Math.round(distanceM(facts.rider_location, facts.drop) / 100) / 10
            : null,
        }
      : { assigned: false },
    timeline,
    as_of: now.toISOString(),
  };
}

/** The tools for one support request, bound to the caller. Records every call and every order read. */
export function createSupportTools(pool: Pool, actor: Actor, offlineAfterS: number, now: Date) {
  const calls: ToolCallRecord[] = [];
  /** Orders the tools have read for this caller, by id. Answers are checked against these. */
  const seen = new Map<string, OrderFacts>();
  let listedOrders: number | null = null;

  async function factsFor(args: unknown): Promise<OrderFacts | { error: string; message: string }> {
    const orderId = (args as { order_id?: unknown } | null)?.order_id;
    if (typeof orderId !== "string" || !UUID.test(orderId)) {
      return { error: "INVALID_ORDER_ID", message: "order_id must be an order's UUID." };
    }
    const [facts] = await loadFacts(pool, [orderId]);
    // Someone else's order looks exactly like a missing one, so the tools reveal nothing about it.
    if (!facts || !canAccess(facts, actor)) {
      return { error: "ORDER_NOT_FOUND", message: "There is no order with this id on the caller's account." };
    }
    seen.set(facts.id, facts);
    return facts;
  }

  async function run(name: string, args: unknown): Promise<object> {
    calls.push({ name, arguments: args });
    switch (name) {
      case "list_my_orders": {
        const orders = (await listOrders(pool, actor, {})).slice(0, 5);
        listedOrders = orders.length;
        return {
          orders: orders.map((order) => ({
            order_id: order.id,
            status: order.status,
            placed_at: order.created_at.toISOString(),
            total: toRupees(order.total_paise),
          })),
        };
      }
      case "get_order_status": {
        const facts = await factsFor(args);
        return "error" in facts ? facts : orderStatusResult(facts, now, offlineAfterS);
      }
      case "get_delay_reasons": {
        const facts = await factsFor(args);
        if ("error" in facts) return facts;
        return {
          order_id: facts.id,
          status: facts.status,
          ...classifyDelay(facts, now, offlineAfterS),
          as_of: now.toISOString(),
        };
      }
      default:
        return { error: "UNKNOWN_TOOL", message: `There is no tool called ${name}.` };
    }
  }

  return {
    run,
    calls,
    seen,
    /** How many orders list_my_orders returned, or null if it was not called. */
    listedOrders: () => listedOrders,
  };
}

export type SupportTools = ReturnType<typeof createSupportTools>;
