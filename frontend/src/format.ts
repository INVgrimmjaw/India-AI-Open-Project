import type { OrderStatus, Point, Stage } from "./api";

const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit" });

export const rupees = (amount: number) => money.format(amount);
export const timeOf = (iso: string | null | undefined) => (iso ? clock.format(new Date(iso)) : "–");
export const shortId = (id: string) => `#${id.slice(0, 8).toUpperCase()}`;

export function distance(metres: number | null | undefined): string {
  if (metres === null || metres === undefined) return "–";
  return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(1)} km`;
}

export function minutes(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "–";
  const m = Math.round(seconds / 60);
  return m <= 1 ? "about a minute" : `${m} min`;
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  PLACED: "Placed",
  ACCEPTED: "Preparing",
  READY: "Ready",
  PICKED_UP: "On the way",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export const STAGE_LABEL: Record<Stage, string> = {
  AWAITING_PAYMENT: "Waiting for your payment",
  AWAITING_RESTAURANT: "Waiting for the restaurant to accept",
  PREPARING: "The kitchen is preparing your food",
  FINDING_RIDER: "Finding a rider near the restaurant",
  TO_RESTAURANT: "Your rider is heading to the restaurant",
  TO_CUSTOMER: "Your rider is on the way to you",
  DELIVERED: "Delivered. Enjoy your meal",
  CANCELLED: "This order was cancelled",
};

const M_PER_DEG = 111_320;

/** Straight-line distance, accurate enough for a few kilometres. */
export function metresBetween(a: Point, b: Point): number {
  const north = (b.lat - a.lat) * M_PER_DEG;
  const east = (b.lng - a.lng) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(north, east);
}

/** Moves `from` toward `to` by at most `metres`. */
export function moveToward(from: Point, to: Point, metres: number): Point {
  const left = metresBetween(from, to);
  if (left <= metres) return to;
  const f = metres / left;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

export function offset(point: Point, eastM: number, northM: number): Point {
  return {
    lat: point.lat + northM / M_PER_DEG,
    lng: point.lng + eastM / (M_PER_DEG * Math.cos((point.lat * Math.PI) / 180)),
  };
}

export const newKey = () => crypto.randomUUID();
