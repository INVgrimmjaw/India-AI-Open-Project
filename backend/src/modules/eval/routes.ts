import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { PoolClient } from "pg";
import { Type } from "typebox";
import { withTransaction, type Pool } from "../../db/pool.ts";
import type { Role } from "../../http/auth.ts";
import { errorResponses } from "../../http/errors.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";

const Count = Type.Integer({ minimum: 0, maximum: 1000, default: 0 });
const ActorSchema = Type.Object({ id: Uuid, token: Type.String() });

/** One INSERT for all of them, so creating 1000 actors stays fast. They have no password and cannot log in. */
async function createUsers(tx: PoolClient, role: Role, count: number): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO users (role, name)
     SELECT $1::text, 'Eval ' || $1::text || ' ' || n FROM generate_series(1, $2::int) AS n
     RETURNING id`,
    [role, count],
  );
  return rows.map((row) => row.id);
}

/**
 * Test hook for the automated evaluation. It gives out tokens without a login, so app.ts only
 * registers it when EVAL_HOOKS_ENABLED=true. It never creates admins or tokens for existing users.
 */
export const evalRoutes: FastifyPluginAsyncTypebox<{ pool: Pool }> = async (app, { pool }) => {
  app.post(
    "/api/eval/actors",
    {
      schema: {
        tags: ["eval"],
        summary: "Create test riders, restaurants and customers, with tokens",
        description: "Restaurants are placed at `near`. Riders start online at `near` and go offline if they send no pings.",
        body: Type.Object({
          riders: Count,
          restaurants: Count,
          customers: Count,
          near: LatLng,
          rider_capacity: Type.Integer({ minimum: 1, maximum: 10, default: 2 }),
        }),
        response: {
          201: Type.Object({
            riders: Type.Array(Type.Object({ ...ActorSchema.properties, capacity: Type.Integer() })),
            restaurants: Type.Array(ActorSchema),
            customers: Type.Array(ActorSchema),
          }),
          ...errorResponses(400),
        },
      },
    },
    async (request, reply) => {
      const { near, rider_capacity: capacity, ...counts } = request.body;

      const ids = await withTransaction(pool, async (tx) => {
        const riders = await createUsers(tx, "rider", counts.riders);
        const restaurants = await createUsers(tx, "restaurant", counts.restaurants);
        const customers = await createUsers(tx, "customer", counts.customers);
        await tx.query("INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2", [riders, capacity]);
        // Riders start online at the given point, so they can get offers before their first ping.
        await tx.query(
          `INSERT INTO rider_locations (rider_id, lat, lng, position)
           SELECT unnest($1::uuid[]), $2, $3, ll_to_earth($2, $3)`,
          [riders, near.lat, near.lng],
        );
        await tx.query("INSERT INTO restaurants (id, lat, lng) SELECT unnest($1::uuid[]), $2, $3", [
          restaurants,
          near.lat,
          near.lng,
        ]);
        return { riders, restaurants, customers };
      });

      const token = (id: string, role: Role) => app.jwt.sign({ sub: id, role });
      return reply.status(201).send({
        riders: ids.riders.map((id) => ({ id, token: token(id, "rider"), capacity })),
        restaurants: ids.restaurants.map((id) => ({ id, token: token(id, "restaurant") })),
        customers: ids.customers.map((id) => ({ id, token: token(id, "customer") })),
      });
    },
  );
};
