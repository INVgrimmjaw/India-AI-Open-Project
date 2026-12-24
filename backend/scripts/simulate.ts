/**
 * The G2 simulator: 200 orders and 100 moving riders against a running API, local or live.
 *
 *   npm run simulate                                   # against http://localhost:4000
 *   npm run simulate -- --url https://<service-url> --secret <webhook secret>
 *
 * It creates its actors with the eval hook (EVAL_HOOKS_ENABLED=true). Customers order, pay through
 * the signed webhook (or through mock checkout when no secret is given), and restaurants accept and
 * mark orders READY. Riders ping their position, poll for offers, accept, drive to the restaurant,
 * pick up, drive to each drop and deliver. Time runs fast: riders move at 300 km/h by default.
 *
 * At the end it reads every order back and checks that each was assigned to exactly one rider and
 * that no rider ever held more than their capacity. It exits with 1 if a check fails.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { signPayload } from "../src/modules/payments/signature.ts";

type Point = { lat: number; lng: number };

export interface SimulationOptions {
  baseUrl: string;
  orders: number;
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  /** Riders start within this distance of `near`. Drops are within this distance of their restaurant. */
  areaM: number;
  /** Orders are placed evenly over this many seconds. */
  orderWindowS: number;
  /** Time from ACCEPTED to READY. */
  prepS: number;
  speedKmh: number;
  pingEveryS: number;
  /** How often each rider moves, and polls for offers when it has room. */
  tickMs: number;
  timeoutS: number;
  /** Signs payments as the provider. Without it, payments go through mock checkout. */
  webhookSecret?: string;
  seed: number;
  log: (line: string) => void;
}

export const DEFAULTS: Omit<SimulationOptions, "baseUrl" | "log"> = {
  orders: 200,
  riders: 100,
  restaurants: 10,
  customers: 50,
  near: { lat: 12.9716, lng: 77.5946 },
  areaM: 3000,
  orderWindowS: 60,
  prepS: 3,
  speedKmh: 300,
  pingEveryS: 2,
  tickMs: 1000,
  timeoutS: 300,
  seed: 42,
};

interface Actor {
  id: string;
  token: string;
}

interface OrderRecord {
  id: string;
  customer: Actor;
  restaurant: Actor & { at: Point };
  drop: Point;
  placedAt: number;
  readyAt?: number;
  offeredAt?: number;
  assignedAt?: number;
  deliveredAt?: number;
  acceptedBy: Set<string>;
  batched: boolean;
}

interface Carried {
  order: OrderRecord;
  picked: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A small seeded generator, so a run can be repeated. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const M_PER_DEG = 111_320;
function offset(point: Point, east: number, north: number): Point {
  return {
    lat: point.lat + north / M_PER_DEG,
    lng: point.lng + east / (M_PER_DEG * Math.cos((point.lat * Math.PI) / 180)),
  };
}
function distanceM(a: Point, b: Point): number {
  const north = (b.lat - a.lat) * M_PER_DEG;
  const east = (b.lng - a.lng) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(north, east);
}
/** Moves `from` toward `to` by at most `metres`. */
function step(from: Point, to: Point, metres: number): Point {
  const left = distanceM(from, to);
  if (left <= metres) return to;
  const f = metres / left;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

function percentiles(values: number[]) {
  if (values.length === 0) return { median: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { median: Math.round(at(0.5)), p95: Math.round(at(0.95)), max: Math.round(sorted.at(-1)!) };
}

export async function runSimulation(options: SimulationOptions) {
  const o = options;
  const rand = random(o.seed);
  const within = (center: Point, radiusM: number) => {
    const r = radiusM * Math.sqrt(rand());
    const angle = rand() * 2 * Math.PI;
    return offset(center, r * Math.cos(angle), r * Math.sin(angle));
  };
  const errors = new Map<string, number>();
  const countError = (key: string) => errors.set(key, (errors.get(key) ?? 0) + 1);

  async function api(method: "GET" | "POST", path: string, token?: string, body?: unknown, headers = {}) {
    const route = path.replace(/[0-9a-f-]{36}/g, ":id");
    try {
      const response = await fetch(`${o.baseUrl}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await response.text();
      const json = text ? JSON.parse(text) : null;
      if (response.status >= 400) countError(`${method} ${route} ${response.status} ${json?.error?.code ?? ""}`.trim());
      return { status: response.status, body: json };
    } catch (error) {
      countError(`${method} ${route} network ${(error as Error).message}`);
      return { status: 0, body: null };
    }
  }

  // Actors. Each restaurant gets its own spot; riders and customers start at the centre.
  const startedAt = Date.now();
  const restaurants: (Actor & { at: Point })[] = [];
  for (let i = 0; i < o.restaurants; i += 1) {
    const at = within(o.near, o.areaM / 2);
    const created = await api("POST", "/api/eval/actors", undefined, { restaurants: 1, near: at });
    if (created.status !== 201) throw new Error(`The eval hook refused (${created.status}). Is EVAL_HOOKS_ENABLED=true?`);
    restaurants.push({ ...created.body.restaurants[0], at });
  }
  const created = await api("POST", "/api/eval/actors", undefined, {
    riders: o.riders,
    customers: o.customers,
    near: o.near,
    rider_capacity: 2,
  });
  const customers: Actor[] = created.body.customers;
  const riders = (created.body.riders as (Actor & { capacity: number })[]).map((rider) => ({
    ...rider,
    at: within(o.near, o.areaM),
    carrying: [] as Carried[],
    maxHeld: 0,
    nextPingAt: 0,
  }));
  o.log(`Created ${restaurants.length} restaurants, ${customers.length} customers and ${riders.length} riders.`);

  const orders: OrderRecord[] = [];
  const byId = new Map<string, OrderRecord>();
  const metresPerTick = ((o.speedKmh * 1000) / 3600) * (o.tickMs / 1000);
  let running = true;

  async function ping(rider: (typeof riders)[number]) {
    rider.nextPingAt = Date.now() + o.pingEveryS * 1000;
    await api("POST", `/api/riders/${rider.id}/location`, rider.token, rider.at);
  }

  async function riderLoop(rider: (typeof riders)[number]) {
    await ping(rider);
    while (running) {
      const tickStarted = Date.now();
      // Drive: collect anything not yet picked up, then deliver the nearest drop.
      const unpicked = rider.carrying.find((carried) => !carried.picked);
      const target = unpicked
        ? unpicked.order.restaurant.at
        : rider.carrying
            .map((carried) => carried.order.drop)
            .sort((a, b) => distanceM(rider.at, a) - distanceM(rider.at, b))[0];
      if (target) {
        rider.at = step(rider.at, target, metresPerTick);
        if (distanceM(rider.at, target) < 1) {
          for (const carried of [...rider.carrying]) {
            if (!carried.picked && distanceM(carried.order.restaurant.at, rider.at) < 1) {
              const picked = await api("POST", `/api/orders/${carried.order.id}/status`, rider.token, { status: "PICKED_UP" });
              if (picked.status === 200) carried.picked = true;
            } else if (carried.picked && distanceM(carried.order.drop, rider.at) < 1) {
              const done = await api("POST", `/api/orders/${carried.order.id}/status`, rider.token, { status: "DELIVERED" });
              if (done.status === 200) {
                carried.order.deliveredAt = Date.now();
                rider.carrying.splice(rider.carrying.indexOf(carried), 1);
              }
            }
          }
        }
      }
      if (Date.now() >= rider.nextPingAt) await ping(rider);

      // Look for work while there is room.
      if (rider.carrying.length < rider.capacity) {
        const { body } = await api("GET", `/api/riders/${rider.id}/offers`, rider.token);
        for (const offer of body?.offers ?? []) {
          const order = byId.get(offer.order_id);
          if (!order || rider.carrying.length >= rider.capacity) continue;
          order.offeredAt ??= Date.now();
          const accepted = await api("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
          if (accepted.status !== 200) continue;
          order.acceptedBy.add(rider.id);
          order.assignedAt ??= Date.now();
          order.batched ||= Boolean(offer.batched_with);
          rider.carrying.push({ order, picked: false });
          rider.maxHeld = Math.max(rider.maxHeld, rider.carrying.length);
        }
      }
      await sleep(Math.max(0, o.tickMs - (Date.now() - tickStarted)));
    }
  }

  async function placeOrder(index: number) {
    const customer = customers[index % customers.length]!;
    const restaurant = restaurants[index % restaurants.length]!;
    const drop = within(restaurant.at, o.areaM);
    const placed = await api(
      "POST",
      "/api/orders",
      customer.token,
      {
        restaurant_id: restaurant.id,
        items: [{ name: "Masala Dosa", quantity: 1 + (index % 3), price: 90 }],
        drop: { ...drop, address: `Simulated drop ${index + 1}` },
      },
      { "idempotency-key": randomUUID() },
    );
    if (placed.status !== 201 && placed.status !== 200) return;
    const order: OrderRecord = {
      id: placed.body.id,
      customer,
      restaurant,
      drop,
      placedAt: Date.now(),
      acceptedBy: new Set(),
      batched: false,
    };
    orders.push(order);
    byId.set(order.id, order);

    if (o.webhookSecret) {
      const event = JSON.stringify({
        id: `evt_sim_${randomUUID()}`,
        type: "payment.succeeded",
        data: { order_id: order.id, amount: placed.body.total },
      });
      await api("POST", "/api/payments/webhook", undefined, event, { "x-signature": signPayload(o.webhookSecret, event) });
    } else {
      await api("POST", "/api/payments/mock-checkout", customer.token, { order_id: order.id });
    }
    await api("POST", `/api/orders/${order.id}/status`, restaurant.token, { status: "ACCEPTED" });
    await sleep(o.prepS * 1000);
    const ready = await api("POST", `/api/orders/${order.id}/status`, restaurant.token, { status: "READY" });
    if (ready.status === 200) order.readyAt = Date.now();
  }

  const riderLoops = riders.map((rider) => riderLoop(rider));
  await sleep(Math.min(2000, o.pingEveryS * 1000)); // Riders come online before the first order.

  const placing: Promise<void>[] = [];
  const gapMs = (o.orderWindowS * 1000) / o.orders;
  for (let i = 0; i < o.orders; i += 1) {
    placing.push(placeOrder(i));
    await sleep(gapMs);
  }
  await Promise.all(placing);

  const deadline = startedAt + o.timeoutS * 1000;
  let lastReport = 0;
  while (Date.now() < deadline && orders.some((order) => order.deliveredAt === undefined)) {
    if (Date.now() - lastReport > 5000) {
      lastReport = Date.now();
      const count = (pick: (order: OrderRecord) => unknown) => orders.filter(pick).length;
      o.log(
        `${Math.round((Date.now() - startedAt) / 1000)} s: ${orders.length} placed, ${count((x) => x.readyAt)} ready, ` +
          `${count((x) => x.assignedAt)} assigned, ${count((x) => x.deliveredAt)} delivered`,
      );
    }
    await sleep(250);
  }
  running = false;
  await Promise.all(riderLoops);
  const finishedAt = Date.now();

  // Read every order back and check what the server recorded.
  let doubleAssigned = 0;
  const finalStatus = new Map<string, number>();
  for (let i = 0; i < orders.length; i += 20) {
    await Promise.all(
      orders.slice(i, i + 20).map(async (order) => {
        const { body } = await api("GET", `/api/orders/${order.id}`, order.customer.token);
        finalStatus.set(body?.status ?? "UNKNOWN", (finalStatus.get(body?.status ?? "UNKNOWN") ?? 0) + 1);
        const assigned = (body?.history ?? []).filter((entry: { type: string }) => entry.type === "RIDER_ASSIGNED");
        if (assigned.length > 1) doubleAssigned += 1;
      }),
    );
  }

  const report = {
    orders: orders.length,
    riders: riders.length,
    delivered: orders.filter((order) => order.deliveredAt !== undefined).length,
    final_status: Object.fromEntries(finalStatus),
    double_assigned: doubleAssigned,
    accepted_by_two_riders: orders.filter((order) => order.acceptedBy.size > 1).length,
    over_capacity_riders: riders.filter((rider) => rider.maxHeld > rider.capacity).length,
    shared_rides: orders.filter((order) => order.batched).length,
    ready_to_offer_seen_ms: percentiles(
      orders.filter((x) => x.readyAt && x.offeredAt).map((x) => Math.max(0, x.offeredAt! - x.readyAt!)),
    ),
    ready_to_assigned_ms: percentiles(
      orders.filter((x) => x.readyAt && x.assignedAt).map((x) => Math.max(0, x.assignedAt! - x.readyAt!)),
    ),
    placed_to_delivered_s: percentiles(
      orders.filter((x) => x.deliveredAt).map((x) => (x.deliveredAt! - x.placedAt) / 1000),
    ),
    duration_s: Math.round((finishedAt - startedAt) / 1000),
    http_errors: Object.fromEntries(errors),
  };
  const ok =
    report.delivered === o.orders &&
    report.double_assigned === 0 &&
    report.accepted_by_two_riders === 0 &&
    report.over_capacity_riders === 0;
  return { ok, report };
}

// Run from the command line.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: process.env.SIMULATOR_URL ?? "http://localhost:4000" },
      secret: { type: "string", default: process.env.PAYMENT_WEBHOOK_SECRET },
      orders: { type: "string" },
      riders: { type: "string" },
      restaurants: { type: "string" },
      customers: { type: "string" },
      window: { type: "string" },
      speed: { type: "string" },
      timeout: { type: "string" },
      seed: { type: "string" },
    },
  });
  const number = (value: string | undefined, fallback: number) => (value === undefined ? fallback : Number(value));
  const { ok, report } = await runSimulation({
    ...DEFAULTS,
    baseUrl: values.url!.replace(/\/+$/, ""),
    webhookSecret: values.secret || undefined,
    orders: number(values.orders, DEFAULTS.orders),
    riders: number(values.riders, DEFAULTS.riders),
    restaurants: number(values.restaurants, DEFAULTS.restaurants),
    customers: number(values.customers, DEFAULTS.customers),
    orderWindowS: number(values.window, DEFAULTS.orderWindowS),
    speedKmh: number(values.speed, DEFAULTS.speedKmh),
    timeoutS: number(values.timeout, DEFAULTS.timeoutS),
    seed: number(values.seed, DEFAULTS.seed),
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify(report, null, 2));
  console.log(ok ? "PASS: every order delivered, each by one rider, no rider over capacity." : "FAIL: see the report.");
  process.exit(ok ? 0 : 1);
}
