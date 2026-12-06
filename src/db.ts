import pg from "pg";

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

export interface PoolOptions {
  // Postgres cancels a query that runs longer (ms): for the public API, so that one
  // pathological request cannot hold a connection; never for the listener or the worker.
  statementTimeoutMs?: number;
  // Give up waiting for a free connection after this long (ms) instead of queueing for ever.
  connectionTimeoutMs?: number;
}

export function createPool(
  connectionString: string,
  max = Number(process.env.PG_POOL_MAX ?? 20),
  { statementTimeoutMs = 0, connectionTimeoutMs = 0 }: PoolOptions = {},
): Pool {
  return new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: connectionTimeoutMs,
    options: `-c statement_timeout=${statementTimeoutMs}`,
  });
}

// What Postgres and pg answer when a query ran out of time (statement_timeout) or no
// connection came free in time: the service is busy, the request may be retried.
export function isBusy(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return e?.code === "57014" || /timeout exceeded when trying to connect/i.test(e?.message ?? "");
}

export async function withTransaction<T>(pool: Pool, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
