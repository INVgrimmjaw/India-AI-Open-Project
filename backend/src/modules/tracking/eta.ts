// Delivery time estimates. Pure functions: the same facts and clock always give the same answer,
// which keeps them easy to test and lets the support assistant quote them without guessing.

export interface Point {
  lat: number;
  lng: number;
}

/** Every assumption behind an estimate, in one place so it is easy to tune and to explain. */
export const ETA_MODEL = {
  /** Roads are longer than the straight line between two points. */
  roadFactor: 1.3,
  /** Average riding speed in city traffic: 20 km/h. */
  speedMps: 20_000 / 3600,
  /** Payment clearing and the restaurant accepting. */
  acceptS: 3 * 60,
  /** Kitchen time once the restaurant accepts. */
  prepS: 15 * 60,
  /** Finding a rider and getting them to the restaurant, while no rider is assigned yet. */
  dispatchS: 5 * 60,
  /** Handing the food over at the restaurant. */
  handoverS: 2 * 60,
} as const;

const EARTH_RADIUS_M = 6_371_000;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Straight-line distance in metres (haversine). */
export function distanceM(a: Point, b: Point): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Riding time in seconds between two points. */
export const travelS = (a: Point, b: Point) => (distanceM(a, b) * ETA_MODEL.roadFactor) / ETA_MODEL.speedMps;

/** Riding time for a straight-line distance already known in metres. */
export const travelForMetresS = (metres: number) => (metres * ETA_MODEL.roadFactor) / ETA_MODEL.speedMps;

/** The time promised to the customer when the order is placed: the full estimate from that moment. */
export function promiseDelayS(pickup: Point, drop: Point): number {
  return ETA_MODEL.acceptS + ETA_MODEL.prepS + ETA_MODEL.dispatchS + travelS(pickup, drop);
}

export type Stage =
  | "AWAITING_PAYMENT"
  | "AWAITING_RESTAURANT"
  | "PREPARING"
  | "FINDING_RIDER"
  | "TO_RESTAURANT"
  | "TO_CUSTOMER"
  | "DELIVERED"
  | "CANCELLED";

export interface EtaFacts {
  status: string;
  payment_status: string;
  rider_id: string | null;
  pickup: Point;
  drop: Point;
  rider_location: Point | null;
  accepted_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
}

export interface Eta {
  stage: Stage;
  arrives_at: Date | null;
  /** Seconds from now until the expected arrival. */
  seconds: number | null;
  /** Straight-line metres still to ride: rider to restaurant to customer, as far as is known. */
  distance_m: number | null;
}

/** Where the order is in its journey, and when it should reach the customer. */
export function estimate(facts: EtaFacts, now: Date): Eta {
  const { pickup, drop, rider_location: rider } = facts;
  const nowMs = now.getTime();
  const toDrop = distanceM(pickup, drop);
  const result = (stage: Stage, arrivesMs: number | null, distance: number | null): Eta => ({
    stage,
    arrives_at: arrivesMs === null ? null : new Date(arrivesMs),
    seconds: arrivesMs === null ? null : Math.max(0, Math.round((arrivesMs - nowMs) / 1000)),
    distance_m: distance === null ? null : Math.round(distance),
  });
  const ride = travelForMetresS(toDrop) * 1000;

  switch (facts.status) {
    case "PLACED": {
      const stage = facts.payment_status === "PAID" ? "AWAITING_RESTAURANT" : "AWAITING_PAYMENT";
      const waitS = ETA_MODEL.acceptS + ETA_MODEL.prepS + ETA_MODEL.dispatchS;
      return result(stage, nowMs + waitS * 1000 + ride, toDrop);
    }
    case "ACCEPTED": {
      const acceptedMs = facts.accepted_at?.getTime() ?? nowMs;
      const foodReadyMs = Math.max(nowMs, acceptedMs + ETA_MODEL.prepS * 1000);
      return result("PREPARING", foodReadyMs + ETA_MODEL.dispatchS * 1000 + ride, toDrop);
    }
    case "READY": {
      if (!facts.rider_id) return result("FINDING_RIDER", nowMs + ETA_MODEL.dispatchS * 1000 + ride, toDrop);
      if (!rider) return result("TO_RESTAURANT", nowMs + ETA_MODEL.dispatchS * 1000 + ride, toDrop);
      const toPickup = distanceM(rider, pickup);
      const arrives = nowMs + (travelForMetresS(toPickup) + ETA_MODEL.handoverS) * 1000 + ride;
      return result("TO_RESTAURANT", arrives, toPickup + toDrop);
    }
    case "PICKED_UP": {
      if (rider) {
        const left = distanceM(rider, drop);
        return result("TO_CUSTOMER", nowMs + travelForMetresS(left) * 1000, left);
      }
      // No position yet: assume the ride started at pickup and goes at the usual speed.
      const pickedMs = facts.picked_up_at?.getTime() ?? nowMs;
      return result("TO_CUSTOMER", Math.max(nowMs, pickedMs + ride), null);
    }
    case "DELIVERED":
      return { ...result("DELIVERED", facts.delivered_at?.getTime() ?? nowMs, 0), seconds: 0 };
    default:
      return result("CANCELLED", null, null);
  }
}
