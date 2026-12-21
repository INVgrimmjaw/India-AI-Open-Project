import pg from "pg";

// Every bigint column in this schema holds paise, far below 2^53, so a JS number is exact.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Pool = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(connectionString: string, ssl = false): Pool {
  return new pg.Pool({ connectionString, ssl, max: 10 });
}

/** Runs `work` in one transaction: commits if it resolves, rolls back if it throws. */
export async function withTransaction<T>(pool: Pool, work: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // If the rollback fails too, the connection is unusable and must not go back to the pool.
    await client.query("ROLLBACK").catch((rollbackError: Error) => (broken = rollbackError));
    throw error;
  } finally {
    client.release(broken);
  }
}
