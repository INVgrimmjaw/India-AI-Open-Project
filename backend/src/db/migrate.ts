import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPool, withTransaction, type Pool } from "./pool.ts";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);
const LOCK_ID = 727_001;

/** Applies every migrations/*.sql file that has not run yet, in filename order, all or nothing. */
export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();

  return withTransaction(pool, async (tx) => {
    // Two instances starting together would both try to migrate. The lock makes the second one wait.
    await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    await tx.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await tx.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(rows.map((row) => row.name));

    const applied: string[] = [];
    for (const name of files.filter((file) => !done.has(file))) {
      await tx.query(await readFile(new URL(name, MIGRATIONS_DIR), "utf8"));
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      applied.push(name);
    }
    return applied;
  });
}

// Lets `npm run migrate` run this file directly.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error("Missing environment variable DATABASE_URL. See .env.example.");
  const pool = createPool(process.env.DATABASE_URL, { ssl: process.env.DATABASE_SSL === "true" });
  try {
    const applied = await migrate(pool);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
  } finally {
    await pool.end();
  }
}
