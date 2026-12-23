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

export interface GroqConfig {
  /** Without a key, support answers come from fixed rules over the same order data. */
  apiKey?: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
}

export interface Config {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  databaseSsl: boolean;
  /** Connections for API requests. The worker and the listener have their own on top. */
  databasePoolSize: number;
  jwtSecret: string;
  jwtExpiresIn: string;
  webhookSecret: string;
  evalHooksEnabled: boolean;
  riderOfflineAfterS: number;
  /** How often live tracking reads the positions of riders that someone is following. */
  trackingPollMs: number;
  /** When set, the server creates the demo logins at startup with this password. */
  seedPassword?: string;
  dispatch: DispatchConfig;
  groq: GroqConfig;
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

  const seedPassword = env.SEED_PASSWORD || undefined;
  if (seedPassword && seedPassword.length < 8) throw new Error("SEED_PASSWORD must be at least 8 characters long.");

  return {
    port,
    host: env.HOST || "0.0.0.0",
    logLevel: env.LOG_LEVEL || "info",
    databaseUrl: required("DATABASE_URL"),
    databaseSsl: env.DATABASE_SSL === "true",
    databasePoolSize: wholeNumber("DATABASE_POOL_SIZE", 10),
    jwtSecret,
    jwtExpiresIn: env.JWT_EXPIRES_IN || "12h",
    webhookSecret: required("PAYMENT_WEBHOOK_SECRET"),
    evalHooksEnabled: env.EVAL_HOOKS_ENABLED === "true",
    riderOfflineAfterS: wholeNumber("RIDER_OFFLINE_AFTER_SECONDS", 60),
    trackingPollMs: wholeNumber("TRACKING_POLL_MS", 1000),
    seedPassword,
    groq: {
      apiKey: env.GROQ_API_KEY || undefined,
      model: env.GROQ_MODEL || "openai/gpt-oss-120b",
      baseUrl: (env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
      timeoutMs: wholeNumber("GROQ_TIMEOUT_MS", 10_000),
    },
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
