import type { Queryable } from "../../db/pool.ts";
import { notFound } from "../../http/errors.ts";
import type { OrderStatus, PaymentStatus } from "../orders/state-machine.ts";
import type { EtaFacts, Point } from "./eta.ts";

/**
 * Everything known about an order's progress, read from the database in one query. Live tracking,
 * the support assistant and the ops delay report all work from this, so they cannot disagree.
 */
export interface OrderFacts extends EtaFacts {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_paise: number;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  drop: Point & { address: string | null };
  created_at: Date;
  promised_at: Date;
  rider_seen_at: Date | null;
  paid_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  cancelled_at: Date | null;
  /** Times the worker found no free rider nearby (once per wait, not once per retry). */
  no_rider_waits: number;
  /** Offers that riders declined or let run out. */
  offers_missed: number;
  /** How far the assigned rider was from the restaurant when offered the order. */
  assigned_distance_m: number | null;
  /** The newest history entry these facts include. */
  last_event_id: number;
}

interface FactsRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_paise: number;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  drop_lat: number;
  drop_lng: number;
  drop_address: string | null;
  created_at: Date;
  promised_at: Date;
  pickup_lat: number;
  pickup_lng: number;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_seen_at: Date | null;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  no_rider_waits: number;
  offers_missed: number;
  assigned_distance_m: number | null;
  last_event_id: number;
}

export async function loadFacts(db: Queryable, orderIds: string[]): Promise<OrderFacts[]> {
  const { rows } = await db.query<FactsRow>(
    `SELECT o.id, o.status, o.payment_status, o.total_paise, o.customer_id, o.restaurant_id, o.rider_id,
            o.drop_lat, o.drop_lng, o.drop_address, o.created_at, o.promised_at,
            r.lat AS pickup_lat, r.lng AS pickup_lng,
            l.lat AS rider_lat, l.lng AS rider_lng, l.updated_at AS rider_seen_at,
            e.paid_at, e.accepted_at, e.ready_at, e.assigned_at, e.picked_up_at, e.delivered_at, e.cancelled_at,
            e.no_rider_waits, e.offers_missed, e.last_event_id, a.distance_m AS assigned_distance_m
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     LEFT JOIN rider_locations l ON l.rider_id = o.rider_id
     LEFT JOIN offers a ON a.order_id = o.id AND a.status = 'ACCEPTED'
     CROSS JOIN LATERAL (
       SELECT min(created_at) FILTER (WHERE type = 'PAYMENT_PAID')        AS paid_at,
              min(created_at) FILTER (WHERE to_status = 'ACCEPTED')       AS accepted_at,
              min(created_at) FILTER (WHERE to_status = 'READY')          AS ready_at,
              max(created_at) FILTER (WHERE type = 'RIDER_ASSIGNED')      AS assigned_at,
              min(created_at) FILTER (WHERE to_status = 'PICKED_UP')      AS picked_up_at,
              min(created_at) FILTER (WHERE to_status = 'DELIVERED')      AS delivered_at,
              min(created_at) FILTER (WHERE to_status = 'CANCELLED')      AS cancelled_at,
              count(*) FILTER (WHERE type = 'NO_RIDER_NEARBY')::int        AS no_rider_waits,
              count(*) FILTER (WHERE type IN ('OFFER_EXPIRED', 'OFFER_DECLINED'))::int AS offers_missed,
              coalesce(max(id), 0) AS last_event_id
       FROM order_events WHERE order_id = o.id
     ) e
     WHERE o.id = ANY($1::uuid[])`,
    [orderIds],
  );
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total_paise: row.total_paise,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng, address: row.drop_address },
    created_at: row.created_at,
    promised_at: row.promised_at,
    rider_location:
      row.rider_lat === null || row.rider_lng === null ? null : { lat: row.rider_lat, lng: row.rider_lng },
    rider_seen_at: row.rider_seen_at,
    paid_at: row.paid_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    no_rider_waits: row.no_rider_waits,
    offers_missed: row.offers_missed,
    assigned_distance_m: row.assigned_distance_m,
    last_event_id: row.last_event_id,
  }));
}

export async function loadOrderFacts(db: Queryable, orderId: string): Promise<OrderFacts> {
  const [facts] = await loadFacts(db, [orderId]);
  if (!facts) throw notFound("Order not found.");
  return facts;
}

export const FINISHED_STATUSES: ReadonlySet<string> = new Set(["DELIVERED", "CANCELLED"]);
