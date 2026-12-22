import { randomUUID } from "node:crypto";
import jwt from "@fastify/jwt";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import Fastify from "fastify";
import { Type } from "typebox";
import type { Config } from "./config.ts";
import type { Pool } from "./db/pool.ts";
import { registerErrorHandling } from "./http/errors.ts";
import { authRoutes } from "./modules/auth/routes.ts";
import { evalRoutes } from "./modules/eval/routes.ts";
import { orderRoutes } from "./modules/orders/routes.ts";
import { paymentRoutes } from "./modules/payments/routes.ts";
import { riderRoutes } from "./modules/riders/routes.ts";

/** Wires the modules together. Tests call this too, so it does not open a port or run migrations. */
export async function buildApp(config: Config, pool: Pool) {
  const app = Fastify({
    logger: { level: config.logLevel },
    genReqId: () => randomUUID(),
    // Coercion would turn {"lat": null} into 0 and accept "5" as a number. Refuse those instead.
    ajv: { customOptions: { coerceTypes: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  registerErrorHandling(app);

  await app.register(jwt, {
    secret: config.jwtSecret,
    sign: { algorithm: "HS256", expiresIn: config.jwtExpiresIn },
    verify: { algorithms: ["HS256"] },
  });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Tomato Live API", version: "0.1.0", description: "Order dispatch and live tracking backend." },
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.get(
    "/health",
    {
      schema: {
        tags: ["ops"],
        summary: "Is the API up and connected to its database?",
        response: { 200: Type.Object({ status: Type.String() }) },
      },
    },
    async () => {
      await pool.query("SELECT 1");
      return { status: "ok" };
    },
  );

  await app.register(authRoutes, { pool });
  await app.register(orderRoutes, { pool });
  await app.register(riderRoutes, {
    pool,
    offlineAfterS: config.riderOfflineAfterS,
    offerTimeoutS: config.dispatch.offerTimeoutS,
  });
  await app.register(paymentRoutes, { pool, webhookSecret: config.webhookSecret });
  if (config.evalHooksEnabled) await app.register(evalRoutes, { pool });

  return app;
}
