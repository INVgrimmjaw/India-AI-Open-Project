import { randomUUID } from "node:crypto";
import { after } from "node:test";
import { buildApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import type { Role } from "../src/http/auth.ts";
import { signPayload } from "../src/modules/payments/signature.ts";

export const WEBHOOK_SECRET = "test-webhook-secret";
export const NEAR = { lat: 12.9716, lng: 77.5946 };

interface TestActor {
  id: string;
  token: string;
}

/**
 * Starts the real app against the test database, without opening a port.
 * Test files run at the same time and share the database, so every test creates its own actors
 * and no test may assume that a table is empty.
 */
export async function startApp(overrides: Partial<Config> = {}) {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to an empty database used only for tests.");

  const pool = createPool(databaseUrl);
  await migrate(pool);
  const app = await buildApp(
    {
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      databaseUrl,
      databaseSsl: false,
      jwtSecret: "test-jwt-secret-that-is-long-enough-123",
      jwtExpiresIn: "1h",
      webhookSecret: WEBHOOK_SECRET,
      evalHooksEnabled: true,
      ...overrides,
    },
    pool,
  );
  after(async () => {
    await app.close();
    await pool.end();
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

  const createActors = async (counts: { riders?: number; restaurants?: number; customers?: number }) => {
    const { body } = await call("POST", "/api/eval/actors", undefined, { ...counts, near: NEAR });
    return body as Record<"riders" | "restaurants" | "customers", TestActor[]>;
  };

  /** One customer, restaurant, rider and admin, plus a placed order worth 250.50. */
  const scenario = async () => {
    const actors = await createActors({ riders: 1, restaurants: 1, customers: 1 });
    const [customer, restaurant, rider] = [actors.customers[0]!, actors.restaurants[0]!, actors.riders[0]!];
    const { rows } = await pool.query("INSERT INTO users (role, name) VALUES ('admin', 'Test Admin') RETURNING id");
    const admin = { id: rows[0].id as string, token: app.jwt.sign({ sub: rows[0].id, role: "admin" as Role }) };
    const body = orderBody(restaurant.id);
    const placed = await call("POST", "/api/orders", customer.token, body, { "idempotency-key": randomUUID() });
    const order = placed.body as { id: string; status: string; total: number };

    const setStatus = (token: string, status: string, reason?: string) =>
      call("POST", `/api/orders/${order.id}/status`, token, { status, ...(reason ? { reason } : {}) });
    // Assigning riders is the dispatch worker's job (day 2), so tests write the column directly.
    const assignRider = () => pool.query("UPDATE orders SET rider_id = $2 WHERE id = $1", [order.id, rider.id]);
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

  return { app, pool, call, createActors, scenario, sendWebhook };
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
