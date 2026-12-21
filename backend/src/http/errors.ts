import type { FastifyError, FastifyInstance } from "fastify";
import { Type } from "typebox";

/** An expected failure. Anything else that is thrown is reported as a 500 without its message. */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, "VALIDATION_ERROR", message, details);
export const unauthorized = (message: string) => new AppError(401, "UNAUTHORIZED", message);
export const forbidden = (message: string) => new AppError(403, "FORBIDDEN", message);
export const notFound = (message: string) => new AppError(404, "NOT_FOUND", message);

/** The one error shape used by every endpoint. */
export const ErrorResponse = Type.Object(
  {
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
      details: Type.Optional(Type.Unknown()),
    }),
    request_id: Type.String(),
  },
  { description: "Error" },
);

export function errorResponses(...codes: number[]) {
  return Object.fromEntries(codes.map((code) => [code, ErrorResponse]));
}

// Codes for failures that Fastify raises before a handler runs.
const CODE_BY_STATUS: Record<number, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
};

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler<FastifyError | AppError>((error, request, reply) => {
    const body = (code: string, message: string, details?: unknown) => ({
      error: { code, message, ...(details === undefined ? {} : { details }) },
      request_id: request.id,
    });

    if (error instanceof AppError) {
      return reply.status(error.statusCode).send(body(error.code, error.message, error.details));
    }
    if (error.validation) {
      const details = error.validation.map((issue) => ({
        field: `${error.validationContext ?? "body"}${issue.instancePath.replaceAll("/", ".")}`,
        message: issue.message,
      }));
      return reply.status(400).send(body("VALIDATION_ERROR", "The request is not valid.", details));
    }
    const status = error.statusCode ?? 500;
    if (status < 500) {
      return reply.status(status).send(body(CODE_BY_STATUS[status] ?? "REQUEST_FAILED", error.message));
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.status(500).send(body("INTERNAL_ERROR", "Something went wrong on our side."));
  });

  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      error: { code: "NOT_FOUND", message: `No route for ${request.method} ${request.url.split("?")[0]}` },
      request_id: request.id,
    }),
  );
}
