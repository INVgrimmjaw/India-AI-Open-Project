import type { Actor, Role } from "../../http/auth.ts";
import { AppError, forbidden } from "../../http/errors.ts";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = "PENDING" | "PAID" | "REFUND_DUE";

/**
 * Every legal move, and the roles that may make it. A move that is not listed is illegal.
 * Admins may make any legal move, so [] means "admin only".
 *
 * Cancellation: a customer can cancel until the restaurant accepts, a restaurant until the food is
 * ready, and an admin until a rider picks it up. After pickup nobody can cancel.
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: { ACCEPTED: ["restaurant"], CANCELLED: ["customer", "restaurant"] },
  ACCEPTED: { READY: ["restaurant"], CANCELLED: ["restaurant"] },
  READY: { PICKED_UP: ["rider"], CANCELLED: [] },
  PICKED_UP: { DELIVERED: ["rider"] },
  DELIVERED: {},
  CANCELLED: {},
};

export interface OrderState {
  status: OrderStatus;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

/** Is this caller part of the order? Decides who may read it, and is the first check before changing it. */
export function canAccess(order: OrderState, actor: Actor): boolean {
  switch (actor.role) {
    case "admin":
      return true;
    case "customer":
      return order.customer_id === actor.id;
    case "restaurant":
      return order.restaurant_id === actor.id;
    case "rider":
      return order.rider_id === actor.id;
  }
}

/** Throws unless `actor` may move `order` to `to` right now. It has no side effects. */
export function assertTransition(order: OrderState, to: OrderStatus, actor: Actor): void {
  if (!canAccess(order, actor)) throw forbidden("This order belongs to someone else.");

  const moves = TRANSITIONS[order.status];
  const roles = moves[to];
  if (!roles) {
    throw new AppError(409, "INVALID_TRANSITION", `An order cannot go from ${order.status} to ${to}.`, {
      from: order.status,
      to,
      allowed: Object.keys(moves),
    });
  }
  if (actor.role !== "admin" && !roles.includes(actor.role)) {
    throw forbidden(`A ${actor.role} cannot move an order from ${order.status} to ${to}.`);
  }
  if (to === "ACCEPTED" && order.payment_status !== "PAID") {
    throw new AppError(409, "PAYMENT_REQUIRED", "The order cannot be accepted until its payment succeeds.");
  }
  if (to === "PICKED_UP" && !order.rider_id) {
    throw new AppError(409, "NO_RIDER_ASSIGNED", "The order cannot be picked up before a rider is assigned.");
  }
}
