import "@fastify/jwt";
import type { FastifyRequest } from "fastify";
import { forbidden, unauthorized } from "./errors.ts";

export type Role = "customer" | "restaurant" | "rider" | "admin";

/** Who is calling. `id` is also the restaurant id or rider id when the role is one of those. */
export interface Actor {
  id: string;
  role: Role;
}

export interface TokenPayload {
  sub: string;
  role: Role;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: TokenPayload;
    user: TokenPayload;
  }
}

/**
 * Route guard: a valid token is required, and its role must be listed. No roles listed means any role.
 * Used as an onRequest hook, so callers without access are turned away before their body is read.
 */
export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    try {
      await request.jwtVerify();
    } catch {
      throw unauthorized("Send a valid token as 'Authorization: Bearer <token>'.");
    }
    if (roles.length > 0 && !roles.includes(request.user.role)) {
      throw forbidden(`This action needs one of these roles: ${roles.join(", ")}.`);
    }
  };
}

export function actorOf(request: FastifyRequest): Actor {
  return { id: request.user.sub, role: request.user.role };
}

/** Marks a route as needing a token in the OpenAPI document. */
export const bearerAuth = [{ bearerAuth: [] }];
