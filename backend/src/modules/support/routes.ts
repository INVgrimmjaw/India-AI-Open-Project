import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses } from "../../http/errors.ts";
import { RATE_RULES, type RateLimiter } from "../../http/rate-limit.ts";
import { Uuid } from "../../http/schemas.ts";
import { DELAY_CODES, type DelayCode as Code } from "./delays.ts";
import { askSupport, delayReport, type SupportSettings } from "./service.ts";

const TextOrNull = Type.Union([Type.String(), Type.Null()]);
const DelayCode = Type.Unsafe<Code>({ type: "string", enum: [...DELAY_CODES] });
const DelayReason = Type.Object({ code: DelayCode, minutes: Type.Integer(), detail: Type.String() });
const DelayFields = {
  is_late: Type.Boolean(),
  minutes_late: Type.Integer(),
  promised_at: Type.String(),
  expected_at: TextOrNull,
  primary_reason: Type.Union([DelayCode, Type.Null()]),
  reasons: Type.Array(DelayReason),
};

const SupportAnswer = Type.Object({
  answer: Type.String(),
  order_id: Type.Union([Uuid, Type.Null()]),
  answered_by: Type.Union([Type.Literal("groq"), Type.Literal("rules")]),
  model: TextOrNull,
  fallback_reason: Type.Union([Type.String(), Type.Null()], {
    description:
      "Why the rules answered instead of the model: AI_NOT_CONFIGURED, AI_UNAVAILABLE, or a failed grounding check",
  }),
  tool_calls: Type.Array(Type.Object({ name: Type.String(), arguments: Type.Unknown() })),
  facts: Type.Union([
    Type.Object(
      {
        status: Type.String(),
        status_meaning: Type.String(),
        payment_status: Type.String(),
        eta: Type.Object({
          stage: Type.String(),
          expected_at: TextOrNull,
          minutes_away: Type.Union([Type.Integer(), Type.Null()]),
        }),
        promised_at: Type.String(),
        is_late: Type.Boolean(),
        minutes_late: Type.Integer(),
        primary_reason: Type.Union([DelayCode, Type.Null()]),
        delay_reasons: Type.Array(DelayReason),
      },
      { description: "The data the answer was checked against, straight from the database" },
    ),
    Type.Null(),
  ]),
});

export const supportRoutes: FastifyPluginAsyncTypebox<{
  pool: Pool;
  settings: SupportSettings;
  limiter: RateLimiter;
}> = async (app, { pool, settings, limiter }) => {
  app.post(
    "/api/support/ask",
    {
      onRequest: requireRole(),
      preHandler: async (request, reply) => limiter.check(reply, RATE_RULES.support, actorOf(request).id),
      schema: {
        tags: ["support"],
        summary: 'Ask about an order, for example "where is my order?" or "why is it late?"',
        description:
          "Answered by a Groq model that can only read order data through tools (list_my_orders, get_order_status, " +
          "get_delay_reasons), each limited to the caller's own orders. The answer is checked against the real status; " +
          "if it claims something the data does not support, or the model is unavailable, a rules answer built from " +
          "the same tools is returned instead. Without `order_id`, the caller's latest order in progress is used.",
        security: bearerAuth,
        body: Type.Object(
          {
            question: Type.String({ minLength: 1, maxLength: 500 }),
            order_id: Type.Optional(Uuid),
          },
          { examples: [{ question: "Where is my order?" }] },
        ),
        response: { 200: SupportAnswer, ...errorResponses(400, 401, 403, 404, 429) },
      },
    },
    async (request) => {
      const { question, order_id: orderId } = request.body;
      return askSupport(pool, settings, request.log, actorOf(request), {
        question,
        ...(orderId ? { order_id: orderId.toLowerCase() } : {}),
      });
    },
  );

  app.get(
    "/api/ops/delays",
    {
      onRequest: requireRole("admin"),
      schema: {
        tags: ["support"],
        summary: "Late and at-risk orders with their delay reasons, worst first",
        description:
          "Covers the 500 oldest orders in progress. Each step of an order has an expected time; a step more than a " +
          "minute over it is a reason. `by_reason` counts each reason across the listed orders.",
        security: bearerAuth,
        response: {
          200: Type.Object({
            generated_at: Type.String(),
            checked_orders: Type.Integer(),
            late_orders: Type.Integer(),
            by_reason: Type.Record(Type.String(), Type.Integer()),
            orders: Type.Array(
              Type.Object({
                order_id: Uuid,
                status: Type.String(),
                restaurant_id: Uuid,
                rider_id: TextOrNull,
                placed_at: Type.String(),
                ...DelayFields,
              }),
            ),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async () => delayReport(pool, settings.offlineAfterS),
  );
};
