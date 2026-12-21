import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { Pool } from "../../db/pool.ts";
import { badRequest, errorResponses } from "../../http/errors.ts";
import { Uuid } from "../../http/schemas.ts";
import { applyPayment } from "./service.ts";
import { verifySignature } from "./signature.ts";

const EventSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 255 }),
  type: Type.String({ minLength: 1, maxLength: 100, examples: ["payment.succeeded"] }),
  data: Type.Object({
    order_id: Uuid,
    amount: Type.Number({ exclusiveMinimum: 0, description: "Rupees. Must equal the order total." }),
  }),
});
const AnyEvent = Compile(Type.Object({ id: EventSchema.properties.id, type: EventSchema.properties.type }));
const SucceededEvent = Compile(EventSchema);

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw badRequest("The body is not valid JSON.");
  }
}

export const paymentRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; webhookSecret: string }> = async (
  app,
  { pool, webhookSecret },
) => {
  // Keep the exact bytes, because the signature covers them. This applies only inside this plugin.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  app.post(
    "/api/payments/webhook",
    {
      // The schema below is for the OpenAPI page. The handler validates by hand, after the signature check.
      validatorCompiler: () => () => true,
      schema: {
        tags: ["payments"],
        summary: "Receive a signed event from the payment provider",
        description:
          '`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Signatures older than ' +
          "5 minutes are refused. Sending an event id again returns 200 with `duplicate: true` and changes nothing.",
        headers: Type.Object({ "x-signature": Type.String() }),
        body: EventSchema,
        response: {
          200: Type.Object({
            received: Type.Boolean(),
            duplicate: Type.Boolean(),
            ignored: Type.Boolean({ description: "True for event types this API does not use" }),
          }),
          ...errorResponses(400, 401, 404, 422),
        },
      },
    },
    async (request) => {
      const body: unknown = request.body;
      const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      verifySignature(request.headers["x-signature"], raw, webhookSecret);

      const event = parseJson(raw);
      if (!AnyEvent.Check(event)) throw badRequest("The event needs an id and a type.");
      if (event.type !== "payment.succeeded") return { received: true, duplicate: false, ignored: true };
      if (!SucceededEvent.Check(event)) {
        throw badRequest("The event needs data.order_id (uuid) and data.amount (a positive number).");
      }

      const { duplicate } = await applyPayment(pool, event);
      return { received: true, duplicate, ignored: false };
    },
  );
};
