import { useEffect, useMemo, useRef, useState } from "react";
import type { Client, Order, Point, Restaurant, Session } from "../api";
import { MapView, type Pin } from "../components/MapView";
import { ago, distance, newKey, offset, rupees, shortId, STATUS_LABEL } from "../format";
import { usePolling } from "../hooks";
import { Tracking } from "./Tracking";

// There is no menu service in scope (the API takes item names and prices with the order), so every
// restaurant offers this menu.
const MENU = [
  { name: "Masala Dosa", price: 90 },
  { name: "Idli Vada", price: 70 },
  { name: "Paneer Butter Masala", price: 220 },
  { name: "Butter Naan", price: 40 },
  { name: "Veg Biryani", price: 180 },
  { name: "Filter Coffee", price: 35 },
];

const HOME: Point = { lat: 12.9716, lng: 77.5946 };

export function Customer({ api, session }: { api: Client; session: Session }) {
  const [tracking, setTracking] = useState<string | null>(null);
  const [tab, setTab] = useState<"order" | "orders">("order");
  const orders = usePolling(() => api.get<{ orders: Order[] }>("/api/orders"), 5000);

  if (tracking) {
    return (
      <Tracking
        api={api}
        token={session.token}
        role="customer"
        orderId={tracking}
        onBack={() => {
          setTracking(null);
          setTab("orders");
          void orders.refresh();
        }}
      />
    );
  }

  const active = (orders.data?.orders ?? []).filter((order) => !["DELIVERED", "CANCELLED"].includes(order.status));
  return (
    <div>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "order"} onClick={() => setTab("order")}>
          Order food
        </button>
        <button role="tab" aria-selected={tab === "orders"} onClick={() => setTab("orders")}>
          My orders {active.length > 0 && <span className="count">{active.length}</span>}
        </button>
      </div>
      {tab === "order" ? (
        <NewOrder api={api} onPlaced={(id) => setTracking(id)} />
      ) : (
        <OrderList orders={orders.data?.orders ?? null} error={orders.error} onOpen={setTracking} />
      )}
    </div>
  );
}

function OrderList({ orders, error, onOpen }: { orders: Order[] | null; error: string | null; onOpen: (id: string) => void }) {
  if (error) return <p className="error">{error}</p>;
  if (!orders) return <p className="muted">Loading…</p>;
  if (orders.length === 0) return <p className="muted">No orders yet.</p>;
  return (
    <ul className="order-list">
      {orders.map((order) => (
        <li key={order.id}>
          <button className="order-row" onClick={() => onOpen(order.id)}>
            <span className="mono">{shortId(order.id)}</span>
            <span>{order.items.map((item) => `${item.quantity} × ${item.name}`).join(", ")}</span>
            <span>{rupees(order.total)}</span>
            <span className={`status status-${order.status}`}>{STATUS_LABEL[order.status]}</span>
            <span className="muted small">{ago(order.created_at)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function NewOrder({ api, onPlaced }: { api: Client; onPlaced: (id: string) => void }) {
  const [restaurants, setRestaurants] = useState<Restaurant[] | null>(null);
  const [restaurantId, setRestaurantId] = useState<string | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [drop, setDrop] = useState<Point | null>(null);
  const [address, setAddress] = useState("12 MG Road, Bengaluru");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per cart: pressing "Place order" twice, or a retry after a dropped reply, makes one order.
  const idempotencyKey = useRef(newKey());

  useEffect(() => {
    api
      .get<{ restaurants: Restaurant[] }>(`/api/restaurants?lat=${HOME.lat}&lng=${HOME.lng}&limit=12`)
      .then(({ restaurants: list }) => {
        setRestaurants(list);
        setRestaurantId((current) => current ?? list[0]?.id ?? null);
      })
      .catch((failure) => setError((failure as Error).message));
  }, [api]);

  const restaurant = restaurants?.find((candidate) => candidate.id === restaurantId) ?? null;
  useEffect(() => {
    if (restaurant) setDrop((current) => current ?? offset(restaurant, 1200, 1500));
  }, [restaurant]);

  const items = MENU.filter((dish) => (cart[dish.name] ?? 0) > 0).map((dish) => ({ ...dish, quantity: cart[dish.name]! }));
  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const change = (name: string, by: number) => {
    idempotencyKey.current = newKey();
    setCart((current) => ({ ...current, [name]: Math.max(0, Math.min(20, (current[name] ?? 0) + by)) }));
  };

  const pins = useMemo(() => {
    const list: Pin[] = (restaurants ?? []).map((candidate) => ({
      id: candidate.id,
      at: candidate,
      kind: "restaurant",
      label: candidate.id === restaurantId ? candidate.name : undefined,
    }));
    if (drop) list.push({ id: "drop", at: drop, kind: "drop", label: "Deliver here" });
    return list;
  }, [restaurants, restaurantId, drop]);

  async function place() {
    if (!restaurant || !drop || items.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const order = await api.post<Order>(
        "/api/orders",
        {
          restaurant_id: restaurant.id,
          items: items.map(({ name, quantity, price }) => ({ name, quantity, price })),
          drop: { lat: drop.lat, lng: drop.lng, address: address.trim() || undefined },
        },
        { "idempotency-key": idempotencyKey.current },
      );
      idempotencyKey.current = newKey();
      setCart({});
      onPlaced(order.id);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="split">
      <div className="stack">
        <section className="card">
          <h3>Restaurant</h3>
          {!restaurants && !error && <p className="muted">Loading…</p>}
          {restaurants?.length === 0 && <p className="muted">No restaurants yet.</p>}
          <div className="restaurant-list">
            {restaurants?.map((candidate) => (
              <button
                key={candidate.id}
                className={`restaurant ${candidate.id === restaurantId ? "selected" : ""}`}
                onClick={() => {
                  setRestaurantId(candidate.id);
                  setDrop(offset(candidate, 1200, 1500));
                }}
              >
                <b>{candidate.name}</b>
                <span className="muted small">{distance(candidate.distance_m)} away</span>
              </button>
            ))}
          </div>
        </section>

        <section className="card">
          <h3>Menu</h3>
          <ul className="menu">
            {MENU.map((dish) => (
              <li key={dish.name}>
                <span>
                  {dish.name} <span className="muted">{rupees(dish.price)}</span>
                </span>
                <span className="stepper">
                  <button aria-label={`One less ${dish.name}`} onClick={() => change(dish.name, -1)} disabled={!cart[dish.name]}>
                    −
                  </button>
                  <output aria-label={`${dish.name} quantity`}>{cart[dish.name] ?? 0}</output>
                  <button aria-label={`One more ${dish.name}`} onClick={() => change(dish.name, 1)}>
                    +
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <h3>Deliver to</h3>
          <label>
            Address
            <input value={address} maxLength={300} onChange={(e) => setAddress(e.target.value)} />
          </label>
          <p className="muted small">Click the map to move the delivery point.</p>
          <div className="checkout">
            <span>
              Total <b>{rupees(total)}</b>
            </span>
            <button className="primary" disabled={busy || items.length === 0 || !restaurant || !drop} onClick={place}>
              {busy ? "Placing…" : "Place order"}
            </button>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </section>
      </div>
      <MapView
        pins={pins}
        fitKey={restaurantId ?? "none"}
        onPick={(point) => setDrop(point)}
        height="calc(100vh - 220px)"
        label="Choose a restaurant and the delivery point"
      />
    </div>
  );
}
