import type { PoolClient } from "pg";
import { CHANNELS } from "../../db/listener.ts";
import type { Actor } from "../../http/auth.ts";
import { recordEvent } from "../orders/history.ts";

export interface OpenOffer {
  id: string;
  order_id: string;
  rider_id: string;
}

const WAKE_WORKER = `SELECT pg_notify('${CHANNELS.dispatchWake}', '')`;

/**
 * Queues an order for the dispatch worker. Called in the transaction that makes the order READY.
 * The notification wakes an idle worker loop when this commits, instead of at its next poll.
 */
export async function enqueueDispatch(tx: PoolClient, orderId: string): Promise<void> {
  await tx.query(
    `WITH queued AS (
       INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT (order_id) DO NOTHING RETURNING order_id
     )
     ${WAKE_WORKER} FROM queued`,
    [orderId],
  );
}

// While the worker handles an order, it holds the job row's lock and then takes the order's lock.
// Code that already holds the order lock must never wait for a job row, or the two would deadlock.
// So it changes job rows only through SKIP LOCKED. If the worker has the row, the change is skipped,
// and the worker sees the order's new state as soon as it gets the order lock.
const FREE_JOB = "SELECT order_id FROM dispatch_jobs WHERE order_id = $1 FOR UPDATE SKIP LOCKED";

/** Asks the worker to look at the order again now, for example after a rider declines. */
export async function makeJobDue(tx: PoolClient, orderId: string): Promise<void> {
  await tx.query(
    `WITH due AS (UPDATE dispatch_jobs SET run_at = now() WHERE order_id IN (${FREE_JOB}) RETURNING order_id)
     ${WAKE_WORKER} FROM due`,
    [orderId],
  );
}

export async function removeJob(tx: PoolClient, orderId: string): Promise<void> {
  await tx.query(`DELETE FROM dispatch_jobs WHERE order_id IN (${FREE_JOB})`, [orderId]);
}

/** Gives a rider back one slot. The CHECK on riders.load stops it from going below zero. */
export async function releaseRider(tx: PoolClient, riderId: string): Promise<void> {
  await tx.query("UPDATE riders SET load = load - 1 WHERE id = $1", [riderId]);
}

/** Closes a pending offer and frees the rider's slot. The caller must hold the order's row lock. */
export async function closeOffer(
  tx: PoolClient,
  offer: OpenOffer,
  status: "DECLINED" | "EXPIRED" | "CANCELLED",
  actor?: Actor,
): Promise<void> {
  await tx.query("UPDATE offers SET status = $2, responded_at = now() WHERE id = $1", [offer.id, status]);
  await releaseRider(tx, offer.rider_id);
  await recordEvent(tx, {
    orderId: offer.order_id,
    type: `OFFER_${status}`,
    actorId: actor?.id,
    actorRole: actor?.role ?? "system",
    details: { offer_id: offer.id, rider_id: offer.rider_id },
  });
}

/** Takes an order out of dispatch when it is cancelled while READY. The caller must hold the order lock. */
export async function withdrawFromDispatch(tx: PoolClient, order: { id: string; rider_id: string | null }) {
  const { rows } = await tx.query<OpenOffer>(
    "SELECT id, order_id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'",
    [order.id],
  );
  for (const offer of rows) await closeOffer(tx, offer, "CANCELLED");
  if (order.rider_id) await releaseRider(tx, order.rider_id);
  await removeJob(tx, order.id);
}
