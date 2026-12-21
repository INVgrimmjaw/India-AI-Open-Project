// Plays the payment provider: signs a payment.succeeded event and sends it to the webhook.
// Usage: npm run mock:pay -- <order_id> <amount>
import { randomUUID } from "node:crypto";
import { signPayload } from "../src/modules/payments/signature.ts";

const [orderId, amount] = process.argv.slice(2);
const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!orderId || !Number(amount)) throw new Error("Usage: npm run mock:pay -- <order_id> <amount>");
if (!secret) throw new Error("Set PAYMENT_WEBHOOK_SECRET. See .env.example.");

const baseUrl = process.env.API_URL || `http://localhost:${process.env.PORT || 4000}`;
const body = JSON.stringify({
  id: `evt_${randomUUID()}`,
  type: "payment.succeeded",
  data: { order_id: orderId, amount: Number(amount) },
});

const response = await fetch(`${baseUrl}/api/payments/webhook`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-signature": signPayload(secret, body) },
  body,
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
