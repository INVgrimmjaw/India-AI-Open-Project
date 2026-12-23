import type { Pool } from "../../db/pool.ts";
import { AppError } from "../../http/errors.ts";
import { createAccount, type NewAccount } from "./service.ts";

/** One login per role, listed in the README. */
export const DEMO_ACCOUNTS: Omit<NewAccount, "password">[] = [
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

/** Creates the demo logins that do not exist yet. Existing accounts, and their passwords, are left alone. */
export async function seedDemoAccounts(
  pool: Pool,
  password: string,
): Promise<{ created: string[]; existing: string[] }> {
  const created: string[] = [];
  const existing: string[] = [];
  for (const account of DEMO_ACCOUNTS) {
    const { rowCount } = await pool.query("SELECT 1 FROM users WHERE email = $1", [account.email]);
    if (rowCount) {
      existing.push(account.email);
      continue;
    }
    try {
      await createAccount(pool, { ...account, password });
      created.push(account.email);
    } catch (error) {
      // Another instance starting at the same moment created it first.
      if (!(error instanceof AppError && error.code === "EMAIL_TAKEN")) throw error;
      existing.push(account.email);
    }
  }
  return { created, existing };
}
