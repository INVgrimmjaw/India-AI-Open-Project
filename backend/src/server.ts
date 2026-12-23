import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { CHANNELS } from "./db/listener.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { seedDemoAccounts } from "./modules/auth/demo.ts";
import { createDispatcher } from "./modules/dispatch/worker.ts";

const config = loadConfig();
const pool = createPool(config.databaseUrl, { ssl: config.databaseSsl, max: config.databasePoolSize });
const { app, listener } = await buildApp(config, pool);

// An idle connection can drop when the database restarts. Without a listener that would crash the process.
pool.on("error", (error) => app.log.error({ err: error }, "idle database connection failed"));

const applied = await migrate(pool);
if (applied.length > 0) app.log.info({ applied }, "migrations applied");
if (config.seedPassword) {
  const { created } = await seedDemoAccounts(pool, config.seedPassword);
  if (created.length > 0) app.log.info({ created }, "demo accounts created");
}

// The worker gets its own connections, so a burst of API requests cannot hold up dispatch.
const workerPool = createPool(config.databaseUrl, { ssl: config.databaseSsl, max: config.dispatch.concurrency + 1 });
workerPool.on("error", (error) => app.log.error({ err: error }, "idle worker database connection failed"));
const dispatcher = createDispatcher(workerPool, { ...config.dispatch, offlineAfterS: config.riderOfflineAfterS }, app.log);
if (config.dispatch.workerEnabled) {
  listener.on(CHANNELS.dispatchWake, () => dispatcher.wake());
  dispatcher.start();
}

await app.listen({ port: config.port, host: config.host });

// Hosts send SIGTERM before replacing an instance. Finish the current jobs and requests, then close the pools.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "shutting down");
    await dispatcher.stop();
    await app.close();
    await pool.end();
    await workerPool.end();
  });
}
