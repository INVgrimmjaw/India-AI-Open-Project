// Thin client for the Tomato Live API. The app is served by the API itself, so paths are relative.

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type Point = { lat: number; lng: number };
export type OrderStatus = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";

export interface User {
  id: string;
  role: Role;
  name: string;
  email: string | null;
}

export interface Session {
  token: string;
  user: User;
}

export interface Item {
  name: string;
  quantity: number;
  price: number;
}

export interface Order {
  id: string;
  status: OrderStatus;
  total: number;
  payment_status: "PENDING" | "PAID" | "REFUND_DUE";
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  items: Item[];
  drop: Point & { address: string | null };
  promised_at: string;
  created_at: string;
  updated_at: string;
}

export interface HistoryEntry {
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string;
  reason: string | null;
  details: Record<string, unknown> | null;
  at: string;
}

export type OrderWithHistory = Order & { history: HistoryEntry[] };

export interface Restaurant extends Point {
  id: string;
  name: string;
  distance_m: number | null;
}

export interface Offer {
  offer_id: string;
  order_id: string;
  expires_at: string;
  distance_m: number;
  pickup: Point;
  drop: Point;
  total: number;
  batched_with: string | null;
  surge: boolean;
}

export interface RiderStatus {
  id: string;
  name: string;
  capacity: number;
  active_orders: number;
  online: boolean;
  last_seen_at: string | null;
  location: Point | null;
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

export interface TrackingEvent {
  type: "snapshot" | "status" | "location" | "eta";
  order_id: string;
  status: OrderStatus;
  payment_status: Order["payment_status"];
  total: number;
  rider: { id: string; location: Point | null; last_seen_at: string | null; online: boolean } | null;
  pickup: Point;
  drop: Point & { address: string | null };
  eta: { stage: Stage; arrives_at: string | null; seconds: number | null; distance_m: number | null };
  promised_at: string;
  late: boolean;
  minutes_late: number;
  sent_at: string;
}

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  answered_by: "groq" | "rules";
  model: string | null;
  fallback_reason: string | null;
  tool_calls: { name: string; arguments: unknown }[];
}

export interface DelayReason {
  code: string;
  minutes: number;
  detail: string;
}

export interface DelayReport {
  generated_at: string;
  checked_orders: number;
  late_orders: number;
  by_reason: Record<string, number>;
  orders: {
    order_id: string;
    status: OrderStatus;
    restaurant_id: string;
    rider_id: string | null;
    placed_at: string;
    is_late: boolean;
    minutes_late: number;
    primary_reason: string | null;
    reasons: DelayReason[];
  }[];
}

export interface SurgeArea extends Point {
  restaurant_id: string;
  name: string;
  waiting: number;
  free_slots: number;
  surge: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, token?: string, body?: unknown, headers = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Cannot reach the server. Check your connection.");
  }
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: reported below with the status code.
  }
  if (!response.ok) {
    const error = (json as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(response.status, error?.code ?? "HTTP_ERROR", error?.message ?? `Request failed (${response.status}).`);
  }
  return json as T;
}

/** Calls made with one session's token. */
export function client(token: string) {
  return {
    get: <T>(path: string) => request<T>("GET", path, token),
    post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>("POST", path, token, body ?? {}, headers),
  };
}
export type Client = ReturnType<typeof client>;

export const login = (email: string, password: string) =>
  request<Session>("POST", "/api/auth/login", undefined, { email, password });

export type StreamState = "connecting" | "live" | "reconnecting" | "ended" | "failed";

const FINISHED = new Set(["DELIVERED", "CANCELLED"]);

/**
 * Follows an order's live stream. The browser's EventSource cannot send an Authorization header,
 * so this reads the Server-Sent Events with fetch, and reconnects with backoff if the line drops.
 * Returns a function that stops following.
 */
export function followOrder(
  orderId: string,
  token: string,
  onEvent: (event: TrackingEvent) => void,
  onState: (state: StreamState, detail?: string) => void,
): () => void {
  let stopped = false;
  let controller: AbortController | undefined;
  let lastEventId: string | undefined;
  let finished = false;

  async function readOnce(): Promise<"retry" | "stop"> {
    controller = new AbortController();
    onState("connecting");
    const response = await fetch(`/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${token}`, ...(lastEventId ? { "last-event-id": lastEventId } : {}) },
      signal: controller.signal,
    });
    if (response.status === 204) {
      finished = true; // The order was already finished.
      return "stop";
    }
    if (!response.ok || !response.body) {
      const body = await response.json().catch(() => null);
      onState("failed", body?.error?.message ?? `The stream was refused (${response.status}).`);
      return response.status >= 500 ? "retry" : "stop";
    }
    onState("live");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) lastEventId = line.slice(4);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (!data) continue; // A keep-alive comment.
        const event = JSON.parse(data) as TrackingEvent;
        if (FINISHED.has(event.status)) finished = true;
        onEvent(event);
      }
    }
    return finished ? "stop" : "retry";
  }

  void (async () => {
    let attempt = 0;
    while (!stopped) {
      let outcome: "retry" | "stop" = "retry";
      try {
        outcome = await readOnce();
        attempt = 0;
      } catch {
        if (stopped) return;
      }
      if (outcome === "stop" || finished) {
        if (!stopped && finished) onState("ended");
        return;
      }
      onState("reconnecting");
      await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 1000 * 2 ** attempt)));
      attempt += 1;
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
  };
}
