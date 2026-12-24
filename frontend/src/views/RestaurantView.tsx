import { useState } from "react";
import type { Client, Order, OrderStatus } from "../api";
import { ago, rupees, shortId, timeOf } from "../format";
import { useNow, usePolling } from "../hooks";

const COLUMNS: { title: string; statuses: OrderStatus[]; empty: string }[] = [
  { title: "New", statuses: ["PLACED"], empty: "No new orders." },
  { title: "Preparing", statuses: ["ACCEPTED"], empty: "Nothing on the stove." },
  { title: "Ready for pickup", statuses: ["READY"], empty: "No food waiting." },
  { title: "Out for delivery", statuses: ["PICKED_UP"], empty: "No orders on the road." },
];

/** The kitchen's queue: accept paid orders, mark them ready, and see riders take them. */
export function RestaurantView({ api }: { api: Client }) {
  const { data, error, refresh } = usePolling(() => api.get<{ orders: Order[] }>("/api/orders"), 3000);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const now = useNow(15_000);

  async function move(order: Order, status: OrderStatus, reason?: string) {
    setBusy(order.id);
    setNotice(null);
    try {
      await api.post(`/api/orders/${order.id}/status`, { status, ...(reason ? { reason } : {}) });
      await refresh();
    } catch (failure) {
      setNotice((failure as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const orders = data?.orders ?? [];
  const done = orders.filter((order) => order.status === "DELIVERED" || order.status === "CANCELLED").slice(0, 8);

  return (
    <div>
      <div className="section-head">
        <h2>Kitchen</h2>
        <p className="muted small">Updates every 3 seconds. An order can be accepted once it is paid.</p>
      </div>
      {error && <p className="error">{error}</p>}
      {notice && (
        <p className="notice" role="alert">
          {notice}
        </p>
      )}
      <div className="board">
        {COLUMNS.map((column) => {
          const list = orders.filter((order) => column.statuses.includes(order.status));
          return (
            <section className="column" key={column.title} aria-label={column.title}>
              <h3>
                {column.title} <span className="count">{list.length}</span>
              </h3>
              {list.length === 0 && <p className="muted small">{column.empty}</p>}
              {list.map((order) => (
                <article className="card ticket" key={order.id}>
                  <header>
                    <span className="mono">{shortId(order.id)}</span>
                    <span className="muted small">{ago(order.created_at, now)}</span>
                  </header>
                  <ul className="items compact">
                    {order.items.map((item) => (
                      <li key={item.name}>
                        {item.quantity} × {item.name}
                      </li>
                    ))}
                  </ul>
                  <p className="ticket-meta">
                    <b>{rupees(order.total)}</b>
                    <span className={`badge ${order.payment_status === "PAID" ? "ok" : "wait"}`}>
                      {order.payment_status === "PAID" ? "Paid" : order.payment_status === "PENDING" ? "Awaiting payment" : "Refund due"}
                    </span>
                  </p>
                  {order.status === "READY" && (
                    <p className="small">{order.rider_id ? "Rider assigned, on the way" : "Finding a rider…"}</p>
                  )}
                  <p className="muted small">Promised by {timeOf(order.promised_at)}</p>
                  <div className="actions">
                    {order.status === "PLACED" && (
                      <>
                        <button
                          className="primary"
                          disabled={busy === order.id || order.payment_status !== "PAID"}
                          title={order.payment_status !== "PAID" ? "Waiting for the payment to succeed" : undefined}
                          onClick={() => move(order, "ACCEPTED")}
                        >
                          Accept
                        </button>
                        <button className="danger" disabled={busy === order.id} onClick={() => move(order, "CANCELLED", "Kitchen is too busy")}>
                          Reject
                        </button>
                      </>
                    )}
                    {order.status === "ACCEPTED" && (
                      <>
                        <button className="primary" disabled={busy === order.id} onClick={() => move(order, "READY")}>
                          Mark ready
                        </button>
                        <button className="danger" disabled={busy === order.id} onClick={() => move(order, "CANCELLED", "Out of stock")}>
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                </article>
              ))}
            </section>
          );
        })}
      </div>
      {done.length > 0 && (
        <section className="card">
          <h3>Recently finished</h3>
          <ul className="order-list plain">
            {done.map((order) => (
              <li key={order.id} className="order-row static">
                <span className="mono">{shortId(order.id)}</span>
                <span>{order.items.map((item) => `${item.quantity} × ${item.name}`).join(", ")}</span>
                <span>{rupees(order.total)}</span>
                <span className={`status status-${order.status}`}>{order.status === "DELIVERED" ? "Delivered" : "Cancelled"}</span>
                <span className="muted small">{ago(order.updated_at, now)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
