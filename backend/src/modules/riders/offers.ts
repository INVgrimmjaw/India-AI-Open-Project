import type { PoolClient } from "pg";
import { withTransaction, type Pool } from "../../db/pool.ts";
import { AppError, notFound } from "../../http/errors.ts";
import { closeOffer, makeJobDue, removeJob } from "../dispatch/offers.ts";
import { toRupees } from "../orders/money.ts";
import { recordEvent } from "../orders/history.ts";
import { lockOrder, type OrderRow } from "../orders/service.ts";

type Outcome<T> = { ok: true; value: T } | { ok: false; error: AppError };

interface OfferState {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  live: boolean;
}

/** The rider's open offers, oldest first. Offers whose time has run out are left out. */
export async function listOffers(pool: Pool, riderId: string) {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, r.lat AS pickup_lat, r.lng AS pickup_lng,
            o.drop_lat, o.drop_lng, o.total_paise, f.batched_with, f.surge
     FROM offers f
     JOIN orders o ON o.id = f.order_id
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
     ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map((row) => ({
    offer_id: row.offer_id as string,
    order_id: row.order_id as string,
    expires_at: (row.expires_at as Date).toISOString(),
    distance_m: row.distance_m as number,
    pickup: { lat: row.pickup_lat as number, lng: row.pickup_lng as number },
    drop: { lat: row.drop_lat as number, lng: row.drop_lng as number },
    total: toRupees(row.total_paise as number),
    batched_with: (row.batched_with as string | null) ?? null,
    surge: row.surge as boolean,
  }));
}

/**
 * Locks the order that the offer is for. Everything that changes an offer or assigns a rider holds
 * this lock, so for any one order these changes happen one at a time.
 */
async function lockOfferOrder(tx: PoolClient, riderId: string, offerId: string) {
  const { rows } = await tx.query<{ order_id: string }>(
    "SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2",
    [offerId, riderId],
  );
  if (!rows[0]) throw notFound("Offer not found.");
  const order = await lockOrder(tx, rows[0].order_id);
  // Read after taking the lock, so this sees every change committed before it.
  const offer = await tx.query<OfferState>(
    "SELECT id, order_id, rider_id, status, expires_at > now() AS live FROM offers WHERE id = $1",
    [offerId],
  );
  return { order, offer: offer.rows[0]! };
}

const closedOffer = (status: string) =>
  new AppError(409, `OFFER_${status}`, `This offer is ${status.toLowerCase()} and can no longer be accepted.`);

/**
 * Accepts an offer, if it is still open and inside its time limit by the database clock.
 * Accepting again after success returns the same order, so a retried request is safe.
 */
export async function acceptOffer(pool: Pool, riderId: string, offerId: string): Promise<OrderRow> {
  const outcome = await withTransaction(pool, async (tx): Promise<Outcome<OrderRow>> => {
    const { order, offer } = await lockOfferOrder(tx, riderId, offerId);
    if (offer.status === "ACCEPTED") return { ok: true, value: order };
    if (offer.status !== "PENDING") return { ok: false, error: closedOffer(offer.status) };

    if (!offer.live) {
      // Too late. Close the offer now, so the rider's slot is free and the worker moves the order on
      // at once. This is committed, and the rider still gets the error.
      await closeOffer(tx, offer, "EXPIRED");
      await makeJobDue(tx, offer.order_id);
      return {
        ok: false,
        error: new AppError(409, "OFFER_EXPIRED", "The time to accept this offer ran out. The order is going to another rider."),
      };
    }
    // One open offer per order, plus the order lock, means this cannot happen. Checked all the same.
    if (order.status !== "READY" || order.rider_id) {
      return { ok: false, error: new AppError(409, "ORDER_UNAVAILABLE", "This order no longer needs a rider.") };
    }

    await tx.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]);
    const updated = await tx.query<OrderRow>(
      "UPDATE orders SET rider_id = $2, updated_at = now() WHERE id = $1 RETURNING *",
      [order.id, riderId],
    );
    await recordEvent(tx, {
      orderId: order.id,
      type: "RIDER_ASSIGNED",
      actorId: riderId,
      actorRole: "rider",
      details: { offer_id: offerId, rider_id: riderId },
    });
    await removeJob(tx, order.id);
    return { ok: true, value: updated.rows[0]! };
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** Declines an offer. The rider's slot is freed and the worker offers the order to someone else at once. */
export async function declineOffer(pool: Pool, riderId: string, offerId: string): Promise<string> {
  const outcome = await withTransaction(pool, async (tx): Promise<Outcome<string>> => {
    const { offer } = await lockOfferOrder(tx, riderId, offerId);
    if (offer.status === "DECLINED") return { ok: true, value: offer.order_id };
    if (offer.status !== "PENDING") return { ok: false, error: closedOffer(offer.status) };
    await closeOffer(tx, offer, "DECLINED", { id: riderId, role: "rider" });
    await makeJobDue(tx, offer.order_id);
    return { ok: true, value: offer.order_id };
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
