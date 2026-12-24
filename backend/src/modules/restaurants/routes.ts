import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { bearerAuth, requireRole } from "../../http/auth.ts";
import { badRequest, errorResponses } from "../../http/errors.ts";

const Restaurant = Type.Object({
  id: Type.String({ format: "uuid" }),
  name: Type.String(),
  lat: Type.Number(),
  lng: Type.Number(),
  distance_m: Type.Union([Type.Integer(), Type.Null()]),
});

// Query strings are text, and the API turns type coercion off, so numbers are read by hand.
const Decimal = Type.String({ pattern: "^-?\\d{1,3}(\\.\\d+)?$", examples: ["12.9716"] });

/** Restaurants to order from. With a point, the nearest come first. */
export const restaurantRoutes: FastifyPluginAsyncTypebox<{ pool: Pool }> = async (app, { pool }) => {
  app.get(
    "/api/restaurants",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["restaurants"],
        summary: "Restaurants, nearest first when lat and lng are given",
        security: bearerAuth,
        querystring: Type.Object({
          lat: Type.Optional(Decimal),
          lng: Type.Optional(Decimal),
          limit: Type.Optional(Type.String({ pattern: "^\\d{1,3}$", description: "1 to 100, 20 by default" })),
        }),
        response: { 200: Type.Object({ restaurants: Type.Array(Restaurant) }), ...errorResponses(400, 401) },
      },
    },
    async (request) => {
      const lat = request.query.lat === undefined ? null : Number(request.query.lat);
      const lng = request.query.lng === undefined ? null : Number(request.query.lng);
      const limit = Number(request.query.limit ?? 20);
      if ((lat !== null && Math.abs(lat) > 90) || (lng !== null && Math.abs(lng) > 180)) {
        throw badRequest("lat must be within ±90 and lng within ±180.");
      }
      if (limit < 1 || limit > 100) throw badRequest("limit must be between 1 and 100.");
      const near = lat !== null && lng !== null;
      const { rows } = await pool.query(
        `SELECT r.id, u.name, r.lat, r.lng,
                CASE WHEN $1::float8 IS NULL THEN NULL
                     ELSE round(earth_distance(ll_to_earth(r.lat, r.lng), ll_to_earth($1, $2)))::int END AS distance_m
         FROM restaurants r JOIN users u ON u.id = r.id
         ORDER BY ${near ? "distance_m" : "u.name, r.id"}
         LIMIT $3`,
        [near ? lat : null, near ? lng : null, limit],
      );
      return { restaurants: rows };
    },
  );
};
