import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";

const config = loadConfig();
const pool = createPool(config.databaseUrl, { ssl: config.databaseSsl });
const app = await buildApp(config, pool);

// An idle connection can drop when the database restarts. Without a listener that would crash the process.
pool.on("error", (error) => app.log.error({ err: error }, "idle database connection failed"));

const applied = await migrate(pool);
if (applied.length > 0) app.log.info({ applied }, "migrations applied");

await app.listen({ port: config.port, host: config.host });

// Hosts send SIGTERM before replacing an instance. Finish the open requests, then close the pool.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    await pool.end();
  });
}
