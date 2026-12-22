// Runs only the dispatch worker, with no HTTP API. To add dispatch capacity, set
// DISPATCH_WORKER_ENABLED=false on the API and start as many of these processes as needed:
// SKIP LOCKED gives each process different jobs.
import { loadConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { createDispatcher, type Logger } from "./modules/dispatch/worker.ts";

const write = (level: string) => (details: object, message: string) => {
  const { err, ...rest } = details as { err?: unknown };
  const line = { level, time: new Date().toISOString(), message, ...rest, ...(err ? { err: String(err) } : {}) };
  (level === "error" ? console.error : console.log)(JSON.stringify(line));
};
const log: Logger = { info: write("info"), error: write("error") };

const config = loadConfig();
const pool = createPool(config.databaseUrl, { ssl: config.databaseSsl, max: config.dispatch.concurrency + 1 });
pool.on("error", (error) => log.error({ err: error }, "idle database connection failed"));

await migrate(pool);
const dispatcher = createDispatcher(pool, { ...config.dispatch, offlineAfterS: config.riderOfflineAfterS }, log);
dispatcher.start();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    log.info({ signal }, "shutting down");
    await dispatcher.stop();
    await pool.end();
  });
}
