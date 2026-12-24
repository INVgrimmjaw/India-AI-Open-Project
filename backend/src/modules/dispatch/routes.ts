import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses } from "../../http/errors.ts";
import { listDemand, type DemandSettings } from "./demand.ts";

/** Where orders are waiting for riders, and whether each area is in surge. */
export const dispatchRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; settings: DemandSettings }> = async (
  app,
  { pool, settings },
) => {
  app.get(
    "/api/ops/surge",
    {
      onRequest: requireRole("admin"),
      schema: {
        tags: ["ops"],
        summary: "Restaurants with orders waiting for a rider, and whether each area is in surge",
        description:
          `An area is the ${settings.radiusM} m around a restaurant. It is in surge when at least ` +
          `${settings.surgeMinWaiting} orders there wait with no rider and no open offer, and they outnumber ` +
          "the free slots on online riders. In surge, dispatch shares rides more widely.",
        security: bearerAuth,
        response: {
          200: Type.Object({
            generated_at: Type.String(),
            areas: Type.Array(
              Type.Object({
                restaurant_id: Type.String({ format: "uuid" }),
                name: Type.String(),
                lat: Type.Number(),
                lng: Type.Number(),
                waiting: Type.Integer(),
                free_slots: Type.Integer(),
                surge: Type.Boolean(),
              }),
            ),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async () => ({ generated_at: new Date().toISOString(), areas: await listDemand(pool, settings) }),
  );
};
