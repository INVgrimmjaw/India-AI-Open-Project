import type { PoolClient } from "pg";
import type { Pool } from "../../db/pool.ts";

export interface DemandSettings {
  radiusM: number;
  offlineAfterS: number;
  surgeMinWaiting: number;
}

export interface Demand {
  /** READY orders within the radius that have no rider and no open offer. */
  waiting: number;
  /** Free places on online riders within the radius: capacity minus load. */
  free_slots: number;
  surge: boolean;
}

/** In surge when enough orders wait and they outnumber the free slots, so some must wait or share a ride. */
export function isSurge(waiting: number, freeSlots: number, minWaiting: number): boolean {
  return waiting >= minWaiting && waiting > freeSlots;
}

// $1, $2: the point. $3: radius in metres. $4: seconds after which a rider is offline.
const WAITING_NEAR = `
  SELECT count(*)::int FROM orders o
  JOIN restaurants rs ON rs.id = o.restaurant_id
  WHERE o.status = 'READY' AND o.rider_id IS NULL
    AND earth_distance(ll_to_earth(rs.lat, rs.lng), ll_to_earth($1, $2)) <= $3
    AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > now())`;
const FREE_SLOTS_NEAR = `
  SELECT coalesce(sum(r.capacity - r.load), 0)::int FROM rider_locations l
  JOIN riders r ON r.id = l.rider_id
  WHERE earth_box(ll_to_earth($1, $2), $3) @> l.position
    AND earth_distance(l.position::earth, ll_to_earth($1, $2)) <= $3
    AND l.updated_at > now() - make_interval(secs => $4)`;

/** Demand and supply around one point, usually a restaurant. */
export async function measureDemand(
  db: Pool | PoolClient,
  point: { lat: number; lng: number },
  settings: DemandSettings,
): Promise<Demand> {
  const { rows } = await db.query<{ waiting: number; free_slots: number }>(
    `SELECT (${WAITING_NEAR}) AS waiting, (${FREE_SLOTS_NEAR}) AS free_slots`,
    [point.lat, point.lng, settings.radiusM, settings.offlineAfterS],
  );
  const { waiting, free_slots } = rows[0]!;
  return { waiting, free_slots, surge: isSurge(waiting, free_slots, settings.surgeMinWaiting) };
}

/** Every restaurant with orders waiting for a rider, busiest first. For the ops view. */
export async function listDemand(pool: Pool, settings: DemandSettings) {
  const { rows } = await pool.query<{ restaurant_id: string; name: string; lat: number; lng: number }>(
    `SELECT DISTINCT rs.id AS restaurant_id, u.name, rs.lat, rs.lng
     FROM orders o
     JOIN restaurants rs ON rs.id = o.restaurant_id
     JOIN users u ON u.id = rs.id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
     LIMIT 200`,
  );
  const areas = await Promise.all(
    rows.map(async (row) => ({ ...row, ...(await measureDemand(pool, row, settings)) })),
  );
  return areas.sort((a, b) => b.waiting - b.free_slots - (a.waiting - a.free_slots));
}
