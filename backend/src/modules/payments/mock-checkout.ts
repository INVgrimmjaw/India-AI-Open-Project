import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses, notFound } from "../../http/errors.ts";
import { Uuid } from "../../http/schemas.ts";
import { toRupees } from "../orders/money.ts";
import { signPayload } from "./signature.ts";

/**
 * Plays the payment provider for the demo frontend, which cannot hold the webhook secret. It signs
 * a payment.succeeded event and sends it through the real webhook route, so the signature check,
 * the duplicate check and the amount check all run as they would for the provider. Off by default.
 */
export const mockCheckoutRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; webhookSecret: string }> = async (
  app,
  { pool, webhookSecret },
) => {
  app.post(
    "/api/payments/mock-checkout",
    {
      onRequest: requireRole("customer"),
      schema: {
        tags: ["payments"],
        summary: "Demo only: pay for your order through the mock payment provider",
        description:
          "Signs a payment.succeeded event for the order's total and posts it to /api/payments/webhook. " +
          "Returns the webhook's answer. Exists only when MOCK_PAYMENTS_ENABLED=true.",
        security: bearerAuth,
        body: Type.Object({ order_id: Uuid }),
        response: {
          200: Type.Object({ received: Type.Boolean(), duplicate: Type.Boolean(), ignored: Type.Boolean() }),
          ...errorResponses(400, 401, 403, 404, 409, 422),
        },
      },
    },
    async (request, reply) => {
      const { rows } = await pool.query<{ total_paise: number }>(
        "SELECT total_paise FROM orders WHERE id = $1 AND customer_id = $2",
        [request.body.order_id, actorOf(request).id],
      );
      if (!rows[0]) throw notFound("Order not found.");
      const body = JSON.stringify({
        id: `evt_mock_${randomUUID()}`,
        type: "payment.succeeded",
        data: { order_id: request.body.order_id, amount: toRupees(rows[0].total_paise) },
      });
      const result = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: { "content-type": "application/json", "x-signature": signPayload(webhookSecret, body) },
        payload: body,
      });
      return reply.status(result.statusCode as 200).send(result.json());
    },
  );
};
