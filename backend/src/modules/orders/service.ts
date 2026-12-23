import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction, type Pool } from "../../db/pool.ts";
import type { Actor } from "../../http/auth.ts";
import { AppError, forbidden, notFound } from "../../http/errors.ts";
import { enqueueDispatch, releaseRider, withdrawFromDispatch } from "../dispatch/offers.ts";
import { promiseDelayS } from "../tracking/eta.ts";
import { recordEvent } from "./history.ts";
import { toPaise, toRupees } from "./money.ts";
import { assertTransition, canAccess, type OrderState, type OrderStatus } from "./state-machine.ts";

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface NewOrder {
  restaurant_id: string;
  items: OrderItem[];
  drop: { lat: number; lng: number; address?: string };
}

export interface OrderRow extends OrderState {
  id: string;
  items: OrderItem[];
  total_paise: number;
  drop_lat: number;
  drop_lng: number;
  drop_address: string | null;
  request_hash: string;
  promised_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface HistoryEntry {
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string;
  reason: string | null;
  details: Record<string, unknown> | null;
  created_at: Date;
}

/** The public JSON form of an order. */
export function toOrderJson(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    total: toRupees(row.total_paise),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items,
    drop: { lat: row.drop_lat, lng: row.drop_lng, address: row.drop_address },
    promised_at: row.promised_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** Reads an order and holds its row lock until the transaction ends, so changes to it happen one at a time. */
export async function lockOrder(tx: PoolClient, id: string): Promise<OrderRow> {
  const { rows } = await tx.query<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) throw notFound("Order not found.");
  return rows[0];
}

/**
 * Creates an order at most once per (customer, idempotency key).
 * A retry with the same body gets the first order back; the same key with a different body is an error.
 */
export async function createOrder(pool: Pool, customerId: string, key: string, input: NewOrder) {
  // Rebuilt with a fixed field order, so the hash does not depend on how the client ordered its JSON.
  const items = input.items.map(({ name, quantity, price }) => ({ name, quantity, price }));
  const { lat, lng, address = null } = input.drop;
  const requestHash = createHash("sha256")
    .update(JSON.stringify([input.restaurant_id.toLowerCase(), items, lat, lng, address]))
    .digest("hex");
  const totalPaise = items.reduce((sum, item) => sum + toPaise(item.price) * item.quantity, 0);

  return withTransaction(pool, async (tx) => {
    const restaurant = await tx.query<{ lat: number; lng: number }>("SELECT lat, lng FROM restaurants WHERE id = $1", [
      input.restaurant_id,
    ]);
    if (!restaurant.rows[0]) throw notFound("Restaurant not found.");
    // The first ETA, fixed now. Lateness is measured against it.
    const promiseS = promiseDelayS(restaurant.rows[0], { lat, lng });

    // If two retries race, the unique constraint lets one insert through. The other waits here for it
    // to commit, inserts nothing, and then finds the committed order below.
    const inserted = await tx.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total_paise, drop_lat, drop_lng, drop_address,
                           idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, input.restaurant_id, JSON.stringify(items), totalPaise, lat, lng, address, key, requestHash,
        promiseS],
    );
    const order = inserted.rows[0];
    if (order) {
      await recordEvent(tx, {
        orderId: order.id,
        type: "ORDER_PLACED",
        to: "PLACED",
        actorId: customerId,
        actorRole: "customer",
      });
      return { order, replayed: false };
    }

    const { rows } = await tx.query<OrderRow>(
      "SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2",
      [customerId, key],
    );
    const existing = rows[0]!;
    if (existing.request_hash !== requestHash) {
      throw new AppError(
        422,
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used for a different order. Use a new key.",
      );
    }
    return { order: existing, replayed: true };
  });
}

export async function changeStatus(
  pool: Pool,
  orderId: string,
  to: OrderStatus,
  actor: Actor,
  reason?: string,
): Promise<OrderRow> {
  return withTransaction(pool, async (tx) => {
    const order = await lockOrder(tx, orderId);
    assertTransition(order, to, actor);

    // Money already taken for a cancelled order has to go back.
    const paymentStatus =
      to === "CANCELLED" && order.payment_status === "PAID" ? "REFUND_DUE" : order.payment_status;
    const { rows } = await tx.query<OrderRow>(
      "UPDATE orders SET status = $2, payment_status = $3, updated_at = now() WHERE id = $1 RETURNING *",
      [orderId, to, paymentStatus],
    );
    await recordEvent(tx, {
      orderId,
      type: "STATUS_CHANGED",
      from: order.status,
      to,
      actorId: actor.id,
      actorRole: actor.role,
      reason,
    });

    // Dispatch work commits with the status change or not at all, so no READY order is ever missed.
    if (to === "READY") await enqueueDispatch(tx, orderId);
    if (to === "CANCELLED" && order.status === "READY") await withdrawFromDispatch(tx, order);
    if (to === "DELIVERED" && order.rider_id) await releaseRider(tx, order.rider_id);
    return rows[0]!;
  });
}

export async function getOrder(pool: Pool, id: string, actor: Actor) {
  const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);
  const order = rows[0];
  if (!order) throw notFound("Order not found.");
  if (!canAccess(order, actor)) throw forbidden("This order belongs to someone else.");

  const history = await pool.query<HistoryEntry>(
    `SELECT type, from_status, to_status, actor_role, reason, details, created_at
     FROM order_events WHERE order_id = $1 ORDER BY id`,
    [id],
  );
  return { order, history: history.rows };
}

const PAGE_SIZE = 50;
const OWNER_COLUMN = { customer: "customer_id", restaurant: "restaurant_id", rider: "rider_id" } as const;

/**
 * The caller's own orders, newest first. Admins see every order.
 * `before` is the id of the last order on the previous page.
 */
export async function listOrders(pool: Pool, actor: Actor, filter: { status?: OrderStatus; before?: string }) {
  // The column name comes from the fixed map above, never from the request. For admins $1 is only
  // checked for being present, which is always true.
  const owner = actor.role === "admin" ? "$1::uuid IS NOT NULL" : `${OWNER_COLUMN[actor.role]} = $1`;
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders
     WHERE ${owner}
       AND ($2::text IS NULL OR status = $2)
       AND ($3::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM orders WHERE id = $3))
     ORDER BY created_at DESC, id DESC
     LIMIT ${PAGE_SIZE}`,
    [actor.id, filter.status, filter.before],
  );
  return rows;
}
