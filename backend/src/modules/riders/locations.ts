import type { Pool } from "../../db/pool.ts";
import { notFound } from "../../http/errors.ts";

export interface Point {
  lat: number;
  lng: number;
}

export interface RiderStatus {
  id: string;
  name: string;
  capacity: number;
  online: boolean;
  last_seen_at: Date | null;
  location: Point | null;
  active_orders: number;
}

/** Stores a rider's latest position: one statement that overwrites the rider's single row. */
export async function recordLocation(pool: Pool, riderId: string, point: Point): Promise<Date> {
  try {
    const { rows } = await pool.query<{ updated_at: Date }>(
      `INSERT INTO rider_locations (rider_id, lat, lng, position)
       VALUES ($1, $2, $3, ll_to_earth($2, $3))
       ON CONFLICT (rider_id) DO UPDATE
         SET lat = excluded.lat, lng = excluded.lng, position = excluded.position, updated_at = now()
       RETURNING updated_at`,
      [riderId, point.lat, point.lng],
    );
    return rows[0]!.updated_at;
  } catch (error) {
    // A foreign key failure means the token belongs to a rider that no longer exists.
    if ((error as { code?: string }).code === "23503") throw notFound("Rider not found.");
    throw error;
  }
}

/**
 * A rider is online while their last ping is less than `offlineAfterS` seconds old. Nothing has to
 * mark riders offline: every query that needs online riders applies the same rule.
 */
export async function getRider(pool: Pool, riderId: string, offlineAfterS: number): Promise<RiderStatus> {
  const { rows } = await pool.query<RiderStatus & { lat: number | null; lng: number | null }>(
    `SELECT r.id, u.name, r.capacity, l.lat, l.lng, l.updated_at AS last_seen_at,
            coalesce(l.updated_at > now() - make_interval(secs => $2), false) AS online,
            (SELECT count(*)::int FROM orders o
             WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS active_orders
     FROM riders r
     JOIN users u ON u.id = r.id
     LEFT JOIN rider_locations l ON l.rider_id = r.id
     WHERE r.id = $1`,
    [riderId, offlineAfterS],
  );
  const row = rows[0];
  if (!row) throw notFound("Rider not found.");
  const { lat, lng, ...rider } = row;
  return { ...rider, location: lat === null || lng === null ? null : { lat, lng } };
}
