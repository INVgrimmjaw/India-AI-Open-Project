export interface Config {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  databaseSsl: boolean;
  jwtSecret: string;
  jwtExpiresIn: string;
  webhookSecret: string;
  evalHooksEnabled: boolean;
}

/** Reads settings from the environment. Throws at startup, not on the first request that needs one. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing environment variable ${name}. See .env.example.`);
    return value;
  };

  const jwtSecret = required("JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters long.");

  const port = Number(env.PORT || 4000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be a valid port number.");

  return {
    port,
    host: env.HOST || "0.0.0.0",
    logLevel: env.LOG_LEVEL || "info",
    databaseUrl: required("DATABASE_URL"),
    databaseSsl: env.DATABASE_SSL === "true",
    jwtSecret,
    jwtExpiresIn: env.JWT_EXPIRES_IN || "12h",
    webhookSecret: required("PAYMENT_WEBHOOK_SECRET"),
    evalHooksEnabled: env.EVAL_HOOKS_ENABLED === "true",
  };
}
