import { useEffect, useMemo, useState } from "react";
import {
  followOrder,
  type Client,
  type OrderWithHistory,
  type Point,
  type Role,
  type StreamState,
  type TrackingEvent,
} from "../api";
import { MapView, type Pin } from "../components/MapView";
import { SupportChat } from "../components/SupportChat";
import { distance, minutes, rupees, shortId, STAGE_LABEL, STATUS_LABEL, timeOf } from "../format";

const STEPS = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"] as const;
const STEP_LABEL: Record<(typeof STEPS)[number], string> = {
  PLACED: "Placed",
  ACCEPTED: "Accepted",
  READY: "Food ready",
  PICKED_UP: "Picked up",
  DELIVERED: "Delivered",
};

const STATE_LABEL: Record<StreamState, string> = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  ended: "Finished",
  failed: "Not available",
};

interface Props {
  api: Client;
  token: string;
  role: Role;
  orderId: string;
  onBack: () => void;
}

/** One order, live: status, rider on the map, ETA, timeline, and support. */
export function Tracking({ api, token, role, orderId, onBack }: Props) {
  const [live, setLive] = useState<TrackingEvent | null>(null);
  const [state, setState] = useState<StreamState>("connecting");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [order, setOrder] = useState<OrderWithHistory | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLive(null);
    return followOrder(orderId, token, setLive, (next, detail) => {
      setState(next);
      setStreamError(next === "failed" ? (detail ?? null) : null);
    });
  }, [orderId, token]);

  // The stream carries the live picture. The order itself, with items and history, is read again
  // whenever its status or payment changes.
  const statusKey = live ? `${live.status}:${live.payment_status}:${live.rider?.id ?? ""}` : "";
  useEffect(() => {
    let cancelled = false;
    api
      .get<OrderWithHistory>(`/api/orders/${orderId}`)
      .then((loaded) => !cancelled && setOrder(loaded))
      .catch((failure) => !cancelled && setNotice((failure as Error).message));
    return () => {
      cancelled = true;
    };
  }, [api, orderId, statusKey]);

  const reached = useMemo(() => {
    const at = new Map<string, string>();
    for (const entry of order?.history ?? []) {
      if (entry.type === "STATUS_CHANGED" && entry.to_status) at.set(entry.to_status, entry.at);
    }
    if (order) at.set("PLACED", order.created_at);
    return at;
  }, [order]);

  const pins: Pin[] = [];
  let route: Point[] | undefined;
  if (live) {
    pins.push({ id: "pickup", at: live.pickup, kind: "restaurant", label: "Restaurant" });
    pins.push({ id: "drop", at: live.drop, kind: "drop", label: role === "customer" ? "You" : "Drop" });
    const riderAt = live.rider?.location;
    if (riderAt) {
      pins.push({ id: "rider", at: riderAt, kind: live.rider?.online ? "rider" : "rider-offline", label: "Rider" });
      if (live.eta.stage === "TO_RESTAURANT") route = [riderAt, live.pickup, live.drop];
      if (live.eta.stage === "TO_CUSTOMER") route = [riderAt, live.drop];
    } else if (live.status !== "DELIVERED" && live.status !== "CANCELLED") {
      route = [live.pickup, live.drop];
    }
  }

  async function act(run: () => Promise<unknown>, done: string) {
    setBusy(true);
    setNotice(null);
    try {
      await run();
      setNotice(done);
    } catch (failure) {
      setNotice((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const finished = live?.status === "DELIVERED" || live?.status === "CANCELLED";
  const current = live?.status ?? order?.status;
  const currentIndex = STEPS.indexOf((current ?? "PLACED") as (typeof STEPS)[number]);

  return (
    <div className="tracking">
      <div className="tracking-head">
        <button className="link" onClick={onBack}>
          ← Back
        </button>
        <h2>
          Order {shortId(orderId)} {current && <span className={`status status-${current}`}>{STATUS_LABEL[current]}</span>}
        </h2>
        <span className={`live-dot ${state}`} title="Connection to the live stream">
          {STATE_LABEL[state]}
        </span>
      </div>
      {streamError && <p className="error">{streamError}</p>}

      <div className="tracking-grid">
        <div className="tracking-main">
          <section className={`card eta ${live?.late ? "late" : ""}`} aria-live="polite">
            {live ? (
              <>
                <p className="eta-stage">{STAGE_LABEL[live.eta.stage]}</p>
                {!finished && live.eta.seconds !== null && (
                  <p className="eta-big">
                    {minutes(live.eta.seconds)} <span>· about {timeOf(live.eta.arrives_at)}</span>
                  </p>
                )}
                <p className="muted">
                  {live.rider ? `Rider ${live.rider.online ? "online" : "offline"}` : "No rider yet"}
                  {live.eta.distance_m !== null && !finished ? ` · ${distance(live.eta.distance_m)} to go` : ""}
                  {` · promised by ${timeOf(live.promised_at)}`}
                </p>
                {live.late && !finished && <p className="badge late">Running {live.minutes_late} min late</p>}
              </>
            ) : (
              <p className="muted">Loading the live view…</p>
            )}
          </section>

          {role === "customer" && live?.payment_status === "PENDING" && live.status === "PLACED" && (
            <section className="card pay">
              <div>
                <h3>Pay {rupees(live.total)}</h3>
                <p className="muted small">
                  Demo payment: the mock provider sends a signed webhook, as a real one would. The restaurant can
                  accept once it succeeds.
                </p>
              </div>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  act(() => api.post("/api/payments/mock-checkout", { order_id: orderId }), "Payment received.")
                }
              >
                Pay now
              </button>
            </section>
          )}

          <MapView pins={pins} route={route} fitKey={live ? `${orderId}:${live.eta.stage}` : orderId} label="Order map" />

          <ol className="steps" aria-label="Order progress">
            {STEPS.map((step, index) => (
              <li
                key={step}
                className={
                  current === "CANCELLED" ? "" : index < currentIndex ? "done" : index === currentIndex ? "now" : ""
                }
              >
                <b>{STEP_LABEL[step]}</b>
                <span>{reached.has(step) ? timeOf(reached.get(step)) : ""}</span>
              </li>
            ))}
          </ol>
          {current === "CANCELLED" && <p className="error">This order was cancelled.</p>}
        </div>

        <aside className="tracking-side">
          {order && (
            <section className="card">
              <h3>Items</h3>
              <ul className="items">
                {order.items.map((item) => (
                  <li key={item.name}>
                    <span>
                      {item.quantity} × {item.name}
                    </span>
                    <span>{rupees(item.price * item.quantity)}</span>
                  </li>
                ))}
                <li className="total">
                  <span>Total</span>
                  <span>{rupees(order.total)}</span>
                </li>
              </ul>
              {order.drop.address && <p className="muted small">Deliver to {order.drop.address}</p>}
              {role === "customer" && order.status === "PLACED" && (
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() =>
                    act(
                      () => api.post(`/api/orders/${orderId}/status`, { status: "CANCELLED", reason: "Changed my mind" }),
                      "Order cancelled.",
                    )
                  }
                >
                  Cancel order
                </button>
              )}
            </section>
          )}
          {notice && <p className="notice">{notice}</p>}
          <SupportChat api={api} orderId={orderId} />
        </aside>
      </div>
    </div>
  );
}
