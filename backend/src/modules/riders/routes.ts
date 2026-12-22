import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses, forbidden } from "../../http/errors.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";
import { getRider, recordLocation } from "./locations.ts";

const RiderParams = Type.Object({ id: Uuid });

/** Riders act only for themselves. Admins may read any rider's data but not act for them. */
function checkRider(request: FastifyRequest, riderId: string, { adminMayRead = false } = {}): void {
  const actor = actorOf(request);
  if (adminMayRead && actor.role === "admin") return;
  if (actor.role !== "rider" || actor.id !== riderId) {
    throw forbidden("A rider can only use their own rider id.");
  }
}

export const riderRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; offlineAfterS: number }> = async (
  app,
  { pool, offlineAfterS },
) => {
  app.post(
    "/api/riders/:id/location",
    {
      onRequest: requireRole("rider"),
      schema: {
        tags: ["riders"],
        summary: "Report the rider's current position",
        description: `Send every 5 seconds. A rider with no ping for ${offlineAfterS} seconds is offline and gets no offers.`,
        security: bearerAuth,
        params: RiderParams,
        body: Type.Object(LatLng.properties, { examples: [{ lat: 12.9716, lng: 77.5946 }] }),
        response: {
          200: Type.Object({ rider_id: Uuid, lat: Type.Number(), lng: Type.Number(), recorded_at: Type.String() }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      checkRider(request, id);
      const recordedAt = await recordLocation(pool, id, request.body);
      return { rider_id: id, ...request.body, recorded_at: recordedAt.toISOString() };
    },
  );

  app.get(
    "/api/riders/:id",
    {
      onRequest: requireRole("rider", "admin"),
      schema: {
        tags: ["riders"],
        summary: "A rider's position, online status and current orders",
        security: bearerAuth,
        params: RiderParams,
        response: {
          200: Type.Object({
            id: Uuid,
            name: Type.String(),
            capacity: Type.Integer(),
            active_orders: Type.Integer(),
            online: Type.Boolean(),
            last_seen_at: Type.Union([Type.String(), Type.Null()]),
            location: Type.Union([LatLng, Type.Null()]),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (request) => {
      checkRider(request, request.params.id, { adminMayRead: true });
      const rider = await getRider(pool, request.params.id, offlineAfterS);
      return { ...rider, last_seen_at: rider.last_seen_at?.toISOString() ?? null };
    },
  );
};
