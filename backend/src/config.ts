export interface DispatchConfig {
  /** Run the dispatch worker inside the API process. Turn off when separate worker processes run it. */
  workerEnabled: boolean;
  /** Worker loops in this process. Each job mostly waits on the database, so loops overlap well. */
  concurrency: number;
  /** How long an idle loop waits before checking the queue again. */
  pollMs: number;
  /** Only riders this close to the restaurant get offers. */
  radiusM: number;
  /** How long a rider has to accept an offer. */
  offerTimeoutS: number;
  /** How long to wait before looking again when no rider is free. */
  retryS: number;
}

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
  riderOfflineAfterS: number;
  dispatch: DispatchConfig;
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

  const wholeNumber = (name: string, fallback: number): number => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a whole number above 0.`);
    return value;
  };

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
    riderOfflineAfterS: wholeNumber("RIDER_OFFLINE_AFTER_SECONDS", 60),
    dispatch: {
      workerEnabled: env.DISPATCH_WORKER_ENABLED !== "false",
      concurrency: wholeNumber("DISPATCH_CONCURRENCY", 8),
      pollMs: wholeNumber("DISPATCH_POLL_MS", 250),
      radiusM: wholeNumber("DISPATCH_RADIUS_METRES", 5000),
      offerTimeoutS: wholeNumber("OFFER_TIMEOUT_SECONDS", 30),
      retryS: wholeNumber("DISPATCH_RETRY_SECONDS", 2),
    },
  };
}
