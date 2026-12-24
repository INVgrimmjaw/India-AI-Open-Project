import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import type { Pool } from "../../db/pool.ts";
import { actorOf, bearerAuth, requireRole } from "../../http/auth.ts";
import { errorResponses, unauthorized } from "../../http/errors.ts";
import { RATE_RULES, type RateLimiter } from "../../http/rate-limit.ts";
import { LatLng, Uuid } from "../../http/schemas.ts";
import { createAccount, findUser, login, type User } from "./service.ts";

const UserSchema = Type.Object({
  id: Uuid,
  role: Type.String(),
  name: Type.String(),
  email: Type.Union([Type.String(), Type.Null()]),
});
const Session = Type.Object({ token: Type.String(), user: UserSchema });

const Credentials = {
  email: Type.String({ format: "email", maxLength: 254 }),
  // The upper limit stops very long inputs from being used to keep the server busy hashing.
  password: Type.String({ minLength: 8, maxLength: 128 }),
};

export const authRoutes: FastifyPluginAsyncTypebox<{ pool: Pool; limiter: RateLimiter }> = async (
  app,
  { pool, limiter },
) => {
  const session = (user: User) => ({ token: app.jwt.sign({ sub: user.id, role: user.role }), user });

  app.post(
    "/api/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Create a customer, restaurant or rider account",
        description: "Admin accounts cannot be registered here. They are created by the seed script.",
        body: Type.Object({
          role: Type.Union([Type.Literal("customer"), Type.Literal("restaurant"), Type.Literal("rider")]),
          name: Type.String({ minLength: 1, maxLength: 120 }),
          ...Credentials,
          location: Type.Optional(LatLng),
          capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Riders only. Default 2." })),
        }),
        response: { 201: Session, ...errorResponses(400, 409, 429) },
      },
      onRequest: async (request, reply) => limiter.check(reply, RATE_RULES.register, request.ip),
    },
    async (request, reply) => reply.status(201).send(session(await createAccount(pool, request.body))),
  );

  app.post(
    "/api/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Exchange an email and password for a token",
        body: Type.Object(Credentials),
        response: { 200: Session, ...errorResponses(400, 401, 429) },
      },
      // Limited per email as well as per address, so guessing one account's password stays slow
      // even from many addresses.
      preHandler: async (request, reply) => {
        limiter.check(reply, RATE_RULES.loginPerAddress, request.ip);
        limiter.check(reply, RATE_RULES.loginPerEmail, request.body.email.toLowerCase());
      },
    },
    async (request) => session(await login(pool, request.body.email, request.body.password)),
  );

  app.get(
    "/api/auth/me",
    {
      onRequest: requireRole(),
      schema: {
        tags: ["auth"],
        summary: "The account behind the current token",
        security: bearerAuth,
        response: { 200: UserSchema, ...errorResponses(401) },
      },
    },
    async (request) => {
      const user = await findUser(pool, actorOf(request).id);
      if (!user) throw unauthorized("This account no longer exists.");
      return user;
    },
  );
};
