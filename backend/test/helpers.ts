import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { after } from "node:test";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import type { Role } from "../src/http/auth.ts";
import { createDispatcher } from "../src/modules/dispatch/worker.ts";
import { signPayload } from "../src/modules/payments/signature.ts";

export const WEBHOOK_SECRET = "test-webhook-secret";
export const NEAR = { lat: 12.9716, lng: 77.5946 };

/** Moves a point north by a number of metres. */
export const metresNorth = (point: { lat: number; lng: number }, metres: number) => ({
  lat: point.lat + metres / 111_320,
  lng: point.lng,
});

let pointsUsed = 0;
/**
 * A fresh spot for each test, 22 km from the last one. Riders left online by an earlier test are then
 * well outside the dispatch radius and cannot take the next test's orders.
 */
export function nextPoint() {
  pointsUsed += 1;
  return { lat: 8 + pointsUsed * 0.2, lng: 77.5 };
}

// Node runs each test file in its own process, at the same time as the others. Each file gets its own
// schema, emptied when the file starts, so files cannot see each other's riders or orders.
const SCHEMA = `test_${basename(process.argv[1] ?? "unknown").replace(/\.test\.ts$/, "").replace(/\W/g, "_")}`;
let schemaReset: Promise<void> | undefined;

async function resetSchema(databaseUrl: string): Promise<void> {
  const admin = createPool(databaseUrl, { max: 1 });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  } finally {
    await admin.end();
  }
}

interface TestActor {
  id: string;
  token: string;
}

/**
 * Starts the real app against the test database, without opening a port.
 * Tests in one file share its schema, so every test creates its own actors.
 */
export async function startApp(overrides: Partial<Config> = {}) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to an empty database used only for tests.");

  schemaReset ??= resetSchema(databaseUrl);
  await schemaReset;
  const pool = createPool(databaseUrl, { max: 20, searchPath: `${SCHEMA},public` });
  await migrate(pool);
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
    databaseUrl,
    databaseSsl: false,
    jwtSecret: "test-jwt-secret-that-is-long-enough-123",
    jwtExpiresIn: "1h",
    webhookSecret: WEBHOOK_SECRET,
    evalHooksEnabled: true,
    riderOfflineAfterS: 60,
    dispatch: { workerEnabled: false, concurrency: 4, pollMs: 10, radiusM: 5000, offerTimeoutS: 30, retryS: 1 },
    ...overrides,
  };
  const app = await buildApp(config, pool);
  // Not started: tests call dispatcher.drain() to run the worker at a moment they choose.
  // It has its own connections, as in production.
  const workerPool = createPool(databaseUrl, { max: config.dispatch.concurrency + 1, searchPath: `${SCHEMA},public` });
  const dispatcher = createDispatcher(
    workerPool,
    { ...config.dispatch, offlineAfterS: config.riderOfflineAfterS },
    { info: () => {}, error: (details, message) => console.error(message, details) },
  );
  after(async () => {
    await dispatcher.stop();
    await app.close();
    await pool.end();
    await workerPool.end();
  });

  const call = async (method: "GET" | "POST", url: string, token?: string, body?: object, headers = {}) => {
    const response = await app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body ? { payload: body } : {}),
    });
    return { status: response.statusCode, headers: response.headers, body: response.json() };
  };

  const createActors = async (
    counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number },
    near: { lat: number; lng: number } = nextPoint(),
  ) => {
    const { body } = await call("POST", "/api/eval/actors", undefined, { ...counts, near });
    return body as Record<"riders" | "restaurants" | "customers", TestActor[]>;
  };

  const createAdmin = async (): Promise<TestActor> => {
    const { rows } = await pool.query("INSERT INTO users (role, name) VALUES ('admin', 'Test Admin') RETURNING id");
    return { id: rows[0].id, token: app.jwt.sign({ sub: rows[0].id, role: "admin" as Role }) };
  };

  /** Places an order, pays for it, and has the restaurant accept it and mark it READY. */
  const readyOrder = async (customer: TestActor, restaurant: TestActor) => {
    const placed = await call("POST", "/api/orders", customer.token, orderBody(restaurant.id), {
      "idempotency-key": randomUUID(),
    });
    const order = placed.body as { id: string; total: number };
    await sendWebhook(paymentEvent(order.id, order.total));
    for (const status of ["ACCEPTED", "READY"]) {
      const response = await call("POST", `/api/orders/${order.id}/status`, restaurant.token, { status });
      if (response.status !== 200) throw new Error(`${status} failed: ${JSON.stringify(response.body)}`);
    }
    return order;
  };

  const offersOf = async (rider: TestActor) =>
    (await call("GET", `/api/riders/${rider.id}/offers`, rider.token)).body.offers as {
      offer_id: string;
      order_id: string;
      distance_m: number;
    }[];
  const accept = (rider: TestActor, offerId: string) =>
    call("POST", `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);

  /**
   * Checks the rule the database relies on: each rider's load equals the orders they hold plus the
   * offers waiting for them, and never exceeds their capacity.
   */
  const riderLoads = async (riderIds: string[]) => {
    const { rows } = await pool.query(
      `SELECT r.id, r.load, r.capacity,
              (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))
            + (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS held
       FROM riders r WHERE r.id = ANY($1)`,
      [riderIds],
    );
    return rows as { id: string; load: number; capacity: number; held: number }[];
  };

  /** One customer, restaurant, rider and admin, plus a placed order worth 250.50. */
  const scenario = async () => {
    const actors = await createActors({ riders: 1, restaurants: 1, customers: 1 });
    const [customer, restaurant, rider] = [actors.customers[0]!, actors.restaurants[0]!, actors.riders[0]!];
    const admin = await createAdmin();
    const body = orderBody(restaurant.id);
    const placed = await call("POST", "/api/orders", customer.token, body, { "idempotency-key": randomUUID() });
    const order = placed.body as { id: string; status: string; total: number };

    const setStatus = (token: string, status: string, reason?: string) =>
      call("POST", `/api/orders/${order.id}/status`, token, { status, ...(reason ? { reason } : {}) });
    /** Runs the dispatch worker and has the scenario's rider accept the offer. The order must be READY. */
    const assignRider = async () => {
      await dispatcher.drain();
      const offer = (await offersOf(rider)).find((candidate) => candidate.order_id === order.id);
      if (!offer) throw new Error("The rider was not offered the order.");
      return accept(rider, offer.offer_id);
    };
    const pay = (event: PaymentEvent = {}) => sendWebhook(paymentEvent(order.id, order.total, event));
    return { customer, restaurant, rider, admin, order, setStatus, assignRider, pay };
  };

  /** Sends exactly `raw`, signed correctly unless a header is given. */
  const sendWebhook = async (raw: string, signature: string | undefined = signPayload(WEBHOOK_SECRET, raw)) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": signature },
      payload: raw,
    });
    return { status: response.statusCode, body: response.json() };
  };

  return {
    app,
    pool,
    call,
    dispatcher,
    createActors,
    createAdmin,
    readyOrder,
    offersOf,
    accept,
    riderLoads,
    scenario,
    sendWebhook,
  };
}

export function orderBody(restaurantId: string) {
  return {
    restaurant_id: restaurantId,
    items: [
      { name: "Paneer Tikka", quantity: 1, price: 200.5 },
      { name: "Naan", quantity: 2, price: 25 },
    ],
    drop: { lat: 12.98, lng: 77.6, address: "12 MG Road" },
  };
}

interface PaymentEvent {
  id?: string;
  type?: string;
  amount?: number;
}

export function paymentEvent(orderId: string, total: number, event: PaymentEvent = {}): string {
  return JSON.stringify({
    id: event.id ?? `evt_${randomUUID()}`,
    type: event.type ?? "payment.succeeded",
    data: { order_id: orderId, amount: event.amount ?? total },
  });
}
