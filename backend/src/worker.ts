// Runs only the dispatch worker, with no HTTP API. To add dispatch capacity, set
// DISPATCH_WORKER_ENABLED=false on the API and start as many of these processes as needed:
// SKIP LOCKED gives each process different jobs.
import { loadConfig } from "./config.ts";
import { CHANNELS, createListener } from "./db/listener.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { consoleLogger } from "./logger.ts";
import { createDispatcher } from "./modules/dispatch/worker.ts";

const log = consoleLogger();
const config = loadConfig();
const pool = createPool(config.databaseUrl, { ssl: config.databaseSsl, max: config.dispatch.concurrency + 1 });
pool.on("error", (error) => log.error({ err: error }, "idle database connection failed"));

await migrate(pool);
const dispatcher = createDispatcher(pool, { ...config.dispatch, offlineAfterS: config.riderOfflineAfterS }, log);
const listener = createListener(config.databaseUrl, { ssl: config.databaseSsl }, log);
listener.on(CHANNELS.dispatchWake, () => dispatcher.wake());
await listener.start();
dispatcher.start();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    log.info({ signal }, "shutting down");
    await dispatcher.stop();
    await listener.stop();
    await pool.end();
  });
}
