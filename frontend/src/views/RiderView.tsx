import { useEffect, useMemo, useRef, useState } from "react";
import type { Client, Offer, Order, Point, Restaurant, RiderStatus, Session } from "../api";
import { MapView, type Pin } from "../components/MapView";
import { distance, metresBetween, moveToward, rupees, shortId } from "../format";
import { useNow } from "../hooks";

const START: Point = { lat: 12.9655, lng: 77.5885 };
const PING_EVERY_MS = 2000;
const SPEEDS = [
  { label: "City speed, 25 km/h", kmh: 25 },
  { label: "Fast demo, 120 km/h", kmh: 120 },
  { label: "Very fast, 400 km/h", kmh: 400 },
];

type Job = Order & { pickup: Point | null; restaurantName: string };

/**
 * A rider's phone, in the browser. Online, it reports its position every 2 seconds and checks for
 * offers. Auto-drive moves along the route and marks pickup and delivery on arrival; otherwise,
 * click the map to move.
 */
export function RiderView({ api, session }: { api: Client; session: Session }) {
  const riderId = session.user.id;
  const [position, setPosition] = useState<Point | null>(null);
  const [online, setOnline] = useState(false);
  const [autoDrive, setAutoDrive] = useState(true);
  const [speed, setSpeed] = useState(SPEEDS[1]!.kmh);
  const [status, setStatus] = useState<RiderStatus | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [restaurants, setRestaurants] = useState(new Map<string, Restaurant>());
  const [notice, setNotice] = useState<string | null>(null);
  const [lastPing, setLastPing] = useState<string | null>(null);
  const now = useNow(500);

  const here = useRef<Point | null>(null);
  here.current = position;
  const acting = useRef(false);
  // Offers carry the pickup point, so it is known even for a restaurant outside the list above.
  const pickups = useRef(new Map<string, Point>());

  const restaurantAt = (point: Point) =>
    [...restaurants.values()].find((restaurant) => metresBetween(restaurant, point) < 5);

  // Where the rider is, and the restaurants (for pickup points and names).
  useEffect(() => {
    void (async () => {
      try {
        const [rider, list] = await Promise.all([
          api.get<RiderStatus>(`/api/riders/${riderId}`),
          api.get<{ restaurants: Restaurant[] }>(`/api/restaurants?lat=${START.lat}&lng=${START.lng}&limit=100`),
        ]);
        setStatus(rider);
        setPosition(rider.location ?? START);
        setRestaurants(new Map(list.restaurants.map((r) => [r.id, r])));
      } catch (failure) {
        setNotice((failure as Error).message);
        setPosition(START);
      }
    })();
  }, [api, riderId]);

  async function loadWork() {
    const [open, mine, rider] = await Promise.all([
      api.get<{ offers: Offer[] }>(`/api/riders/${riderId}/offers`),
      api.get<{ orders: Order[] }>("/api/orders"),
      api.get<RiderStatus>(`/api/riders/${riderId}`),
    ]);
    for (const offer of open.offers) pickups.current.set(offer.order_id, offer.pickup);
    setOffers(open.offers);
    setStatus(rider);
    setJobs(
      mine.orders
        .filter((order) => order.status === "READY" || order.status === "PICKED_UP")
        .map((order) => {
          const restaurant = restaurants.get(order.restaurant_id);
          const pickup = restaurant ?? pickups.current.get(order.id) ?? null;
          return { ...order, pickup, restaurantName: restaurant?.name ?? "the restaurant" };
        }),
    );
  }

  // Online: ping and look for work.
  useEffect(() => {
    if (!online) return;
    let stopped = false;
    const tick = async () => {
      const at = here.current;
      if (!at || stopped) return;
      try {
        const sent = await api.post<{ recorded_at: string }>(`/api/riders/${riderId}/location`, at);
        setLastPing(sent.recorded_at);
        await loadWork();
      } catch (failure) {
        setNotice((failure as Error).message);
      }
    };
    void tick();
    const timer = setInterval(tick, PING_EVERY_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // loadWork reads the latest restaurants through its closure on each run.
  }, [online, api, riderId, restaurants]);

  // Where to go next: collect anything not picked up, then the nearest drop.
  const target = useMemo(() => {
    const collect = jobs.find((job) => job.status === "READY" && job.pickup);
    if (collect) return { point: collect.pickup!, job: collect, action: "PICKED_UP" as const };
    const at = position;
    const deliver = jobs
      .filter((job) => job.status === "PICKED_UP")
      .sort((a, b) => (at ? metresBetween(at, a.drop) - metresBetween(at, b.drop) : 0))[0];
    return deliver ? { point: deliver.drop as Point, job: deliver, action: "DELIVERED" as const } : null;
  }, [jobs, position]);

  async function setJobStatus(job: Job, next: "PICKED_UP" | "DELIVERED") {
    if (acting.current) return;
    acting.current = true;
    try {
      await api.post(`/api/orders/${job.id}/status`, { status: next });
      // Other READY orders from the same restaurant are collected in the same stop.
      if (next === "PICKED_UP") {
        for (const other of jobs) {
          if (other.id !== job.id && other.status === "READY" && other.restaurant_id === job.restaurant_id) {
            await api.post(`/api/orders/${other.id}/status`, { status: "PICKED_UP" });
          }
        }
      }
      await loadWork();
      setNotice(next === "PICKED_UP" ? "Picked up. Head to the customer." : "Delivered.");
    } catch (failure) {
      setNotice((failure as Error).message);
    } finally {
      acting.current = false;
    }
  }

  // Auto-drive: move once a second toward the target, and act on arrival.
  useEffect(() => {
    if (!online || !autoDrive || !target) return;
    const timer = setInterval(() => {
      const at = here.current;
      if (!at) return;
      const next = moveToward(at, target.point, (speed * 1000) / 3600);
      setPosition(next);
      if (metresBetween(next, target.point) < 1) void setJobStatus(target.job, target.action);
    }, 1000);
    return () => clearInterval(timer);
  }, [online, autoDrive, target, speed]);

  async function respond(offer: Offer, answer: "accept" | "decline") {
    try {
      await api.post(`/api/riders/${riderId}/offers/${offer.offer_id}/${answer}`);
      setNotice(answer === "accept" ? "Order accepted. Head to the restaurant." : "Offer declined.");
      await loadWork();
    } catch (failure) {
      setNotice((failure as Error).message);
      await loadWork().catch(() => {});
    }
  }

  const pins: Pin[] = [];
  if (position) pins.push({ id: "me", at: position, kind: online ? "rider" : "rider-offline", label: "You" });
  for (const job of jobs) {
    if (job.status === "READY" && job.pickup) pins.push({ id: `p-${job.id}`, at: job.pickup, kind: "restaurant", label: job.restaurantName });
    pins.push({ id: `d-${job.id}`, at: job.drop, kind: "drop", label: shortId(job.id) });
  }
  for (const offer of offers) pins.push({ id: `o-${offer.offer_id}`, at: offer.pickup, kind: "restaurant", label: "Offer" });
  const route = position && target ? [position, target.point] : undefined;

  return (
    <div className="split">
      <div className="stack">
        <section className="card">
          <div className="row">
            <h3>{session.user.name}</h3>
            <span className={`badge ${online && status?.online ? "ok" : "wait"}`}>{online ? "Online" : "Offline"}</span>
          </div>
          <p className="muted small">
            Capacity {status?.capacity ?? "–"}, carrying {jobs.length}.{" "}
            {lastPing ? `Last ping ${Math.round((now - new Date(lastPing).getTime()) / 1000)} s ago.` : "Not pinging."}
          </p>
          <div className="actions">
            <button className={online ? "" : "primary"} onClick={() => setOnline((value) => !value)} disabled={!position}>
              {online ? "Go offline" : "Go online"}
            </button>
          </div>
          <label className="toggle">
            <input type="checkbox" checked={autoDrive} onChange={(e) => setAutoDrive(e.target.checked)} />
            Auto-drive: follow the route and update the order on arrival
          </label>
          <label>
            Speed
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {SPEEDS.map((option) => (
                <option key={option.kmh} value={option.kmh}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <p className="muted small">Click the map to move yourself. A rider silent for 60 seconds is offline.</p>
        </section>

        <section className="card">
          <h3>
            Offers <span className="count">{offers.length}</span>
          </h3>
          {!online && <p className="muted small">Go online to get offers.</p>}
          {online && offers.length === 0 && <p className="muted small">Waiting for an order near you…</p>}
          {offers.map((offer) => {
            const left = Math.max(0, Math.round((new Date(offer.expires_at).getTime() - now) / 1000));
            return (
              <article className="offer" key={offer.offer_id}>
                <div className="row">
                  <b>{restaurantAt(offer.pickup)?.name ?? "New order"}</b>
                  <span className={`countdown ${left <= 10 ? "urgent" : ""}`} aria-label={`${left} seconds left`}>
                    {left}s
                  </span>
                </div>
                <p className="small">
                  {distance(offer.distance_m)} to the restaurant, then {distance(metresBetween(offer.pickup, offer.drop))} to the
                  customer · {rupees(offer.total)}
                </p>
                <p>
                  {offer.batched_with && <span className="badge ok">Shared ride with {shortId(offer.batched_with)}</span>}{" "}
                  {offer.surge && <span className="badge late">Surge</span>}
                </p>
                <div className="actions">
                  <button className="primary" onClick={() => respond(offer, "accept")} disabled={left === 0}>
                    Accept
                  </button>
                  <button onClick={() => respond(offer, "decline")}>Decline</button>
                </div>
              </article>
            );
          })}
        </section>

        <section className="card">
          <h3>Current deliveries</h3>
          {jobs.length === 0 && <p className="muted small">None.</p>}
          {jobs.map((job) => (
            <article className="job" key={job.id}>
              <div className="row">
                <b>{shortId(job.id)}</b>
                <span className={`status status-${job.status}`}>{job.status === "READY" ? "Collect" : "Deliver"}</span>
              </div>
              <p className="small">
                {job.status === "READY" ? `Collect from ${job.restaurantName}` : `Deliver to ${job.drop.address ?? "the customer"}`}
                {position && ` · ${distance(metresBetween(position, job.status === "READY" && job.pickup ? job.pickup : job.drop))}`}
              </p>
              <div className="actions">
                {job.status === "READY" && <button onClick={() => setJobStatus(job, "PICKED_UP")}>Picked up</button>}
                {job.status === "PICKED_UP" && <button onClick={() => setJobStatus(job, "DELIVERED")}>Delivered</button>}
              </div>
            </article>
          ))}
        </section>
        {notice && <p className="notice">{notice}</p>}
      </div>
      <MapView
        pins={pins}
        route={route}
        fitKey={`${jobs.map((job) => `${job.id}:${job.status}`).join()}|${offers.length}|${position ? "p" : ""}`}
        onPick={(point) => setPosition(point)}
        height="calc(100vh - 220px)"
        label="Your position, offers and deliveries"
      />
    </div>
  );
}
