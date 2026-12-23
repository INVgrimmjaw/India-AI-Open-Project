import type { PoolClient } from "pg";
import { CHANNELS } from "../../db/listener.ts";
import type { Role } from "../../http/auth.ts";
import type { OrderStatus } from "./state-machine.ts";

export interface OrderEvent {
  orderId: string;
  type: string;
  from?: OrderStatus;
  to?: OrderStatus;
  actorId?: string;
  actorRole: Role | "system";
  reason?: string;
  /** Facts for support and ops, such as which rider was offered the order and how far away they were. */
  details?: Record<string, unknown>;
}

/**
 * Adds an entry to an order's history, in the same transaction as the change it describes.
 * Every change to an order passes through here, so this is also where live tracking hears about
 * it: the notification goes out when the transaction commits, and never if it rolls back.
 */
export async function recordEvent(tx: PoolClient, event: OrderEvent): Promise<void> {
  await tx.query(
    `WITH saved AS (
       INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, reason, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING order_id
     )
     SELECT pg_notify('${CHANNELS.orderChanged}', order_id::text) FROM saved`,
    [
      event.orderId,
      event.type,
      event.from,
      event.to,
      event.actorId,
      event.actorRole,
      event.reason,
      event.details ? JSON.stringify(event.details) : null,
    ],
  );
}
