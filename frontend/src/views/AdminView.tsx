import { useState } from "react";
import type { Client, DelayReport, Order, Session, SurgeArea } from "../api";
import { MapView, type Pin } from "../components/MapView";
import { SupportChat } from "../components/SupportChat";
import { ago, rupees, shortId, STATUS_LABEL, timeOf } from "../format";
import { usePolling } from "../hooks";
import { Tracking } from "./Tracking";

const REASON_LABEL: Record<string, string> = {
  PAYMENT_PENDING: "Payment pending",
  RESTAURANT_SLOW_TO_ACCEPT: "Restaurant slow to accept",
  KITCHEN_DELAY: "Kitchen delay",
  NO_RIDER_AVAILABLE: "No rider available",
  OFFERS_NOT_ACCEPTED: "Offers not accepted",
  DISPATCH_SLOW: "Dispatch slow",
  PICKUP_SLOW: "Pickup slow",
  RIDER_OFFLINE: "Rider offline",
  DELIVERY_SLOW: "Delivery slow",
};

type Tab = "delays" | "surge" | "orders" | "support";

/** Ops: late orders and why, where riders are short, and every order. */
export function AdminView({ api, session }: { api: Client; session: Session }) {
  const [tab, setTab] = useState<Tab>("delays");
  const [tracking, setTracking] = useState<string | null>(null);

  if (tracking) {
    return <Tracking api={api} token={session.token} role="admin" orderId={tracking} onBack={() => setTracking(null)} />;
  }
  return (
    <div>
      <div className="tabs" role="tablist">
        {(
          [
            ["delays", "Late orders"],
            ["surge", "Surge"],
            ["orders", "All orders"],
            ["support", "Support"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "delays" && <Delays api={api} onOpen={setTracking} />}
      {tab === "surge" && <Surge api={api} />}
      {tab === "orders" && <AllOrders api={api} onOpen={setTracking} />}
      {tab === "support" && <SupportAny api={api} />}
    </div>
  );
}

function Delays({ api, onOpen }: { api: Client; onOpen: (id: string) => void }) {
  const { data, error } = usePolling(() => api.get<DelayReport>("/api/ops/delays"), 5000);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <section className="card">
      <div className="section-head">
        <h3>
          {data.late_orders} late of {data.checked_orders} orders in progress
        </h3>
        <p className="muted small">Reasons come from fixed rules over each order's timeline, not from AI.</p>
      </div>
      <p className="chips">
        {Object.entries(data.by_reason).map(([code, count]) => (
          <span key={code} className="badge">
            {REASON_LABEL[code] ?? code}: {count}
          </span>
        ))}
      </p>
      {data.orders.length === 0 ? (
        <p className="muted">Nothing is late or at risk.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Status</th>
                <th>Placed</th>
                <th>Late by</th>
                <th>Main reason</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {data.orders.map((order) => (
                <tr key={order.order_id}>
                  <td>
                    <button className="link mono" onClick={() => onOpen(order.order_id)}>
                      {shortId(order.order_id)}
                    </button>
                  </td>
                  <td>
                    <span className={`status status-${order.status}`}>{STATUS_LABEL[order.status]}</span>
                  </td>
                  <td>{ago(order.placed_at)}</td>
                  <td>{order.is_late ? `${order.minutes_late} min` : "At risk"}</td>
                  <td>{order.primary_reason ? (REASON_LABEL[order.primary_reason] ?? order.primary_reason) : "–"}</td>
                  <td className="small">{order.reasons.map((reason) => reason.detail).join(" ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Surge({ api }: { api: Client }) {
  const { data, error } = usePolling(() => api.get<{ areas: SurgeArea[] }>("/api/ops/surge"), 5000);
  const pins: Pin[] = (data?.areas ?? []).map((area) => ({
    id: area.restaurant_id,
    at: area,
    kind: area.surge ? "surge" : "restaurant",
    label: `${area.waiting} waiting`,
  }));
  return (
    <div className="split">
      <section className="card">
        <h3>Orders waiting for a rider</h3>
        <p className="muted small">
          An area is in surge when at least 3 orders wait and they outnumber the free rider slots nearby. Dispatch then
          shares rides more widely, so riders carry two orders.
        </p>
        {error && <p className="error">{error}</p>}
        {data && data.areas.length === 0 && <p className="muted">No orders are waiting for a rider.</p>}
        {data && data.areas.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Restaurant</th>
                  <th>Waiting</th>
                  <th>Free slots</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {data.areas.map((area) => (
                  <tr key={area.restaurant_id}>
                    <td>{area.name}</td>
                    <td>{area.waiting}</td>
                    <td>{area.free_slots}</td>
                    <td>{area.surge ? <span className="badge late">Surge</span> : <span className="badge ok">Normal</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <MapView pins={pins} fitKey={String(pins.length)} label="Areas with waiting orders" />
    </div>
  );
}

function AllOrders({ api, onOpen }: { api: Client; onOpen: (id: string) => void }) {
  const { data, error } = usePolling(() => api.get<{ orders: Order[] }>("/api/orders"), 5000);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <section className="card">
      <h3>Latest orders</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Order</th>
              <th>Status</th>
              <th>Payment</th>
              <th>Total</th>
              <th>Placed</th>
              <th>Promised</th>
              <th>Rider</th>
            </tr>
          </thead>
          <tbody>
            {data.orders.map((order) => (
              <tr key={order.id}>
                <td>
                  <button className="link mono" onClick={() => onOpen(order.id)}>
                    {shortId(order.id)}
                  </button>
                </td>
                <td>
                  <span className={`status status-${order.status}`}>{STATUS_LABEL[order.status]}</span>
                </td>
                <td>{order.payment_status}</td>
                <td>{rupees(order.total)}</td>
                <td>{ago(order.created_at)}</td>
                <td>{timeOf(order.promised_at)}</td>
                <td className="mono">{order.rider_id ? shortId(order.rider_id) : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SupportAny({ api }: { api: Client }) {
  const [orderId, setOrderId] = useState("");
  const valid = /^[0-9a-f-]{36}$/i.test(orderId.trim());
  return (
    <div className="narrow">
      <label>
        Order id
        <input
          value={orderId}
          onChange={(e) => setOrderId(e.target.value)}
          placeholder="Paste a full order id"
          spellCheck={false}
        />
      </label>
      <SupportChat key={valid ? orderId : "none"} api={api} orderId={valid ? orderId.trim().toLowerCase() : undefined} />
    </div>
  );
}
