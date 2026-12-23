import type { ServerResponse } from "node:http";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses, forbidden } from "../../http/errors.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";
import { canAccess } from "../orders/state-machine.ts";
import { FINISHED_STATUSES, loadOrderFacts } from "./facts.ts";
import type { TrackingHub, TrackingStream } from "./hub.ts";

const TextOrNull = Type.Union([Type.String(), Type.Null()]);
const NumberOrNull = Type.Union([Type.Number(), Type.Null()]);

/** Shown at /docs. Each `data:` line of the stream is one of these. */
export const TrackingEventSchema = Type.Object({
  type: Type.Union([Type.Literal("snapshot"), Type.Literal("status"), Type.Literal("location"), Type.Literal("eta")], {
    description:
      "snapshot: first event. status: the order changed. location: the rider moved. eta: the estimate moved with time",
  }),
  order_id: Uuid,
  status: Type.String(),
  payment_status: Type.String(),
  total: Type.Number(),
  rider: Type.Union([
    Type.Object({
      id: Uuid,
      location: Type.Union([LatLng, Type.Null()]),
      last_seen_at: TextOrNull,
      online: Type.Boolean(),
    }),
    Type.Null(),
  ]),
  pickup: LatLng,
  drop: Type.Object({ ...LatLng.properties, address: TextOrNull }),
  eta: Type.Object({
    stage: Type.String({
      description:
        "AWAITING_PAYMENT, AWAITING_RESTAURANT, PREPARING, FINDING_RIDER, TO_RESTAURANT, TO_CUSTOMER, DELIVERED or CANCELLED",
    }),
    arrives_at: TextOrNull,
    seconds: NumberOrNull,
    distance_m: NumberOrNull,
  }),
  promised_at: Type.String({ description: "The delivery time given when the order was placed" }),
  late: Type.Boolean(),
  minutes_late: Type.Integer(),
  sent_at: Type.String(),
});

/**
 * Writes Server-Sent Events. If a client reads too slowly, only its newest event is kept: every
 * event carries the whole state, so skipping older ones loses nothing.
 */
function sseStream(raw: ServerResponse): TrackingStream {
  let sequence = 0;
  let pending: string | undefined;
  const open = () => !raw.writableEnded && !raw.destroyed;
  raw.on("drain", () => {
    if (!pending || !open()) return;
    const chunk = pending;
    pending = undefined;
    raw.write(chunk);
  });
  return {
    send(event) {
      if (!open()) return;
      sequence += 1;
      const chunk = `id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`;
      if (raw.writableNeedDrain) pending = chunk;
      else raw.write(chunk);
    },
    heartbeat() {
      if (open() && !raw.writableNeedDrain) raw.write(": keep-alive\n\n");
    },
    end() {
      if (!open()) return;
      const last = pending;
      pending = undefined;
      if (last) raw.end(last);
      else raw.end();
    },
  };
}

export const trackingRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; hub: TrackingHub }> = async (
  app,
  { pool, hub },
) => {
  app.get(
    "/api/orders/:id/track",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["tracking"],
        summary: "Follow an order live (Server-Sent Events)",
        description:
          "A `text/event-stream`. The first event is a snapshot; after that an event arrives when the status changes, " +
          "when the assigned rider moves, and when the ETA shifts by 30 seconds or more. Every event carries the whole " +
          "state as JSON on its `data:` line. A comment line keeps the connection open every 15 seconds. The stream " +
          "ends after DELIVERED or CANCELLED. Send the token as `Authorization: Bearer <token>`; browsers can read " +
          "the stream with fetch. A reconnect (with `Last-Event-ID`) to a finished order gets 204, which tells " +
          "EventSource clients to stop.",
        security: bearerAuth,
        params: Type.Object({ id: Uuid }),
        response: {
          200: {
            description: "Server-Sent Events, one TrackingEvent per message",
            content: { "text/event-stream": { schema: TrackingEventSchema } },
          },
          204: Type.Null({ description: "The order is finished and the client was already following it" }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (request, reply) => {
      const facts = await loadOrderFacts(pool, request.params.id);
      if (!canAccess(facts, actorOf(request))) throw forbidden("This order belongs to someone else.");
      if (FINISHED_STATUSES.has(facts.status) && request.headers["last-event-id"] !== undefined) {
        return reply.status(204).send(null);
      }

      // From here the response is a long-lived stream that this code writes itself.
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-request-id": request.id,
      });
      raw.write("retry: 3000\n\n");
      const unsubscribe = hub.subscribe(facts, sseStream(raw));
      raw.on("close", unsubscribe);
    },
  );
};
