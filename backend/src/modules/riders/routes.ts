import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses, forbidden } from "../../http/errors.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";
import { Order } from "../orders/routes.ts";
import { toOrderJson } from "../orders/service.ts";
import { getRider, recordLocation } from "./locations.ts";
import { acceptOffer, declineOffer, listOffers } from "./offers.ts";

const RiderParams = Type.Object({ id: Uuid });
const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });

/** Riders act only for themselves. Admins may read any rider's data but not act for them. */
function checkRider(request: FastifyRequest, riderId: string, { adminMayRead = false } = {}): void {
  const actor = actorOf(request);
  if (adminMayRead && actor.role === "admin") return;
  if (actor.role !== "rider" || actor.id !== riderId) {
    throw forbidden("A rider can only use their own rider id.");
  }
}

interface RiderRouteOptions {
  pool: Pool;
  offlineAfterS: number;
  offerTimeoutS: number;
}

export const riderRoutes: FastifyPluginAsyncTypebox<RiderRouteOptions> = async (
  app,
  { pool, offlineAfterS, offerTimeoutS },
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

  app.get(
    "/api/riders/:id/offers",
    {
      onRequest: requireRole("rider", "admin"),
      schema: {
        tags: ["riders"],
        summary: "The rider's open offers",
        description: `Each offer stays open for ${offerTimeoutS} seconds. Offers that have run out are not listed.`,
        security: bearerAuth,
        params: RiderParams,
        response: {
          200: Type.Object({
            offers: Type.Array(
              Type.Object({
                offer_id: Uuid,
                order_id: Uuid,
                expires_at: Type.String(),
                distance_m: Type.Integer({ description: "From the rider to the restaurant when the offer was made" }),
                pickup: LatLng,
                drop: LatLng,
                total: Type.Number(),
                batched_with: Type.Union([Uuid, Type.Null()], {
                  description: "The order you already carry from this restaurant, when the two share one ride",
                }),
                surge: Type.Boolean({ description: "More orders than free riders near the restaurant" }),
              }),
            ),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (request) => {
      checkRider(request, request.params.id, { adminMayRead: true });
      return { offers: await listOffers(pool, request.params.id) };
    },
  );

  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    {
      onRequest: requireRole("rider"),
      schema: {
        tags: ["riders"],
        summary: "Accept an offer and take the order",
        description:
          `Works only while the offer is open, ${offerTimeoutS} seconds by the database clock. A late accept gets ` +
          "409 OFFER_EXPIRED and the order goes to the next rider at once. Accepting again after success returns the same result.",
        security: bearerAuth,
        params: OfferParams,
        response: {
          200: Type.Object({ offer_id: Uuid, order_id: Uuid, status: Type.Literal("ACCEPTED"), order: Order }),
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (request) => {
      const { id, offerId } = request.params;
      checkRider(request, id);
      const order = await acceptOffer(pool, id, offerId);
      return { offer_id: offerId, order_id: order.id, status: "ACCEPTED" as const, order: toOrderJson(order) };
    },
  );

  app.post(
    "/api/riders/:id/offers/:offerId/decline",
    {
      onRequest: requireRole("rider"),
      schema: {
        tags: ["riders"],
        summary: "Decline an offer so that it goes to the next rider at once",
        security: bearerAuth,
        params: OfferParams,
        response: {
          200: Type.Object({ offer_id: Uuid, order_id: Uuid, status: Type.Literal("DECLINED") }),
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (request) => {
      const { id, offerId } = request.params;
      checkRider(request, id);
      const orderId = await declineOffer(pool, id, offerId);
      return { offer_id: offerId, order_id: orderId, status: "DECLINED" as const };
    },
  );
};
