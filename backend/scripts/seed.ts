// Creates one demo login per role. Safe to run again: accounts that already exist are left alone.
// The server does the same at startup when SEED_PASSWORD is set.
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { seedDemoAccounts } from "../src/modules/auth/demo.ts";

const { DATABASE_URL, DATABASE_SSL, SEED_PASSWORD } = process.env;
if (!DATABASE_URL || !SEED_PASSWORD || SEED_PASSWORD.length < 8) {
  throw new Error("Set DATABASE_URL and a SEED_PASSWORD of at least 8 characters. See .env.example.");
}

const pool = createPool(DATABASE_URL, { ssl: DATABASE_SSL === "true" });
try {
  await migrate(pool);
  const { created, existing } = await seedDemoAccounts(pool, SEED_PASSWORD);
  for (const email of created) console.log(`created  ${email}`);
  for (const email of existing) console.log(`exists   ${email}`);
} finally {
  await pool.end();
}
