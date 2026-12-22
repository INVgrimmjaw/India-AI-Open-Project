// Creates one demo login per role. Safe to run again: accounts that already exist are left alone.
import { migrate } from "../src/db/migrate.ts";
import { createPool } from "../src/db/pool.ts";
import { AppError } from "../src/http/errors.ts";
import { createAccount, type NewAccount } from "../src/modules/auth/service.ts";

const { DATABASE_URL, DATABASE_SSL, SEED_PASSWORD } = process.env;
if (!DATABASE_URL || !SEED_PASSWORD || SEED_PASSWORD.length < 8) {
  throw new Error("Set DATABASE_URL and a SEED_PASSWORD of at least 8 characters. See .env.example.");
}

const accounts: Omit<NewAccount, "password">[] = [
  { role: "admin", name: "Demo Admin", email: "admin@tomato.example" },
  { role: "customer", name: "Demo Customer", email: "customer@tomato.example" },
  {
    role: "restaurant",
    name: "Demo Kitchen",
    email: "restaurant@tomato.example",
    location: { lat: 12.9716, lng: 77.5946 },
  },
  { role: "rider", name: "Demo Rider", email: "rider@tomato.example", capacity: 2 },
];

const pool = createPool(DATABASE_URL, { ssl: DATABASE_SSL === "true" });
try {
  await migrate(pool);
  for (const account of accounts) {
    try {
      const user = await createAccount(pool, { ...account, password: SEED_PASSWORD });
      console.log(`created  ${user.email}  ${user.id}`);
    } catch (error) {
      if (!(error instanceof AppError && error.code === "EMAIL_TAKEN")) throw error;
      console.log(`exists   ${account.email}`);
    }
  }
} finally {
  await pool.end();
}
