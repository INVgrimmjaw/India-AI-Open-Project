import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses } from "../../http/errors.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";
import { changeStatus, createOrder, getOrder, listOrders, toOrderJson } from "./service.ts";

const Status = Type.Union([
  Type.Literal("PLACED"),
  Type.Literal("ACCEPTED"),
  Type.Literal("READY"),
  Type.Literal("PICKED_UP"),
  Type.Literal("DELIVERED"),
  Type.Literal("CANCELLED"),
]);
const TextOrNull = Type.Union([Type.String(), Type.Null()]);

const Item = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  quantity: Type.Integer({ minimum: 1, maximum: 50 }),
  price: Type.Number({ exclusiveMinimum: 0, maximum: 100_000, description: "Rupees for one unit" }),
});

export const Order = Type.Object({
  id: Uuid,
  status: Status,
  total: Type.Number({ description: "Rupees" }),
  payment_status: Type.String({ description: "PENDING, PAID or REFUND_DUE" }),
  customer_id: Uuid,
  restaurant_id: Uuid,
  rider_id: TextOrNull,
  items: Type.Array(Item),
  drop: Type.Object({ lat: Type.Number(), lng: Type.Number(), address: TextOrNull }),
  promised_at: Type.String({ description: "The delivery time given when the order was placed" }),
  created_at: Type.String(),
  updated_at: Type.String(),
});

const OrderWithHistory = Type.Object({
  ...Order.properties,
  history: Type.Array(
    Type.Object({
      type: Type.String(),
      from_status: TextOrNull,
      to_status: TextOrNull,
      actor_role: Type.String(),
      reason: TextOrNull,
      details: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
      at: Type.String(),
    }),
  ),
});

const NewOrderBody = Type.Object(
  {
    restaurant_id: Uuid,
    items: Type.Array(Item, { minItems: 1, maxItems: 50 }),
    drop: Type.Object({ ...LatLng.properties, address: Type.Optional(Type.String({ maxLength: 300 })) }),
  },
  {
    // Shown at /docs. A test sends this example, so it stays valid.
    examples: [
      {
        restaurant_id: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
        items: [{ name: "Masala Dosa", quantity: 2, price: 90 }],
        drop: { lat: 12.98, lng: 77.6, address: "12 MG Road" },
      },
    ],
  },
);

const Params = Type.Object({ id: Uuid });

export const orderRoutes: FastifyPluginAsyncTypebox<{ pool: Pool }> = async (app, { pool }) => {
  app.post(
    "/api/orders",
    {
      onRequest: requireRole("customer"),
      schema: {
        tags: ["orders"],
        summary: "Place an order",
        description:
          "Safe to retry: the same Idempotency-Key and body return the first order, with the header " +
          "`Idempotency-Replayed: true`. The same key with a different body is a 422.",
        security: bearerAuth,
        headers: Type.Object({ "idempotency-key": Type.String({ minLength: 1, maxLength: 255 }) }),
        body: NewOrderBody,
        response: { 201: Order, ...errorResponses(400, 401, 403, 404, 422) },
      },
    },
    async (request, reply) => {
      const key = request.headers["idempotency-key"];
      const { order, replayed } = await createOrder(pool, actorOf(request).id, key, request.body);
      if (replayed) reply.header("Idempotency-Replayed", "true");
      return reply.status(201).send(toOrderJson(order));
    },
  );

  app.get(
    "/api/orders",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["orders"],
        summary: "List your orders, newest first, 50 at a time",
        security: bearerAuth,
        querystring: Type.Object({
          status: Type.Optional(Status),
          before: Type.Optional(
            Type.String({ format: "uuid", description: "Id of the last order on the previous page" }),
          ),
        }),
        response: { 200: Type.Object({ orders: Type.Array(Order) }), ...errorResponses(400, 401) },
      },
    },
    async (request) => ({ orders: (await listOrders(pool, actorOf(request), request.query)).map(toOrderJson) }),
  );

  app.get(
    "/api/orders/:id",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["orders"],
        summary: "One order with its history",
        security: bearerAuth,
        params: Params,
        response: { 200: OrderWithHistory, ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (request) => {
      const { order, history } = await getOrder(pool, request.params.id, actorOf(request));
      return {
        ...toOrderJson(order),
        history: history.map(({ created_at, ...entry }) => ({ ...entry, at: created_at.toISOString() })),
      };
    },
  );

  app.post(
    "/api/orders/:id/status",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["orders"],
        summary: "Move an order to its next status",
        description:
          "PLACED → ACCEPTED → READY (restaurant), READY → PICKED_UP → DELIVERED (assigned rider). " +
          "CANCELLED: customer while PLACED, restaurant while PLACED or ACCEPTED, admin until pickup.",
        security: bearerAuth,
        params: Params,
        body: Type.Object({ status: Status, reason: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })) }),
        response: { 200: Order, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (request) => {
      const { status, reason } = request.body;
      return toOrderJson(await changeStatus(pool, request.params.id, status, actorOf(request), reason));
    },
  );
};
