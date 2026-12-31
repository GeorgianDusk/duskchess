/** PostgreSQL access: a pool, transactions that retry when the database asks for it, and the migration runner. */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.PoolClient, "query">;

/** No statement of the server takes anywhere near this long. A database that went silent would otherwise hold a game for minutes. */
export const QUERY_TIMEOUT_MS = 10_000;
/** Migrations wait for each other, and may have a large table to go through. */
const MIGRATION_TIMEOUT_MS = 600_000;

export function createDb(
  connectionString: string,
  options: { max?: number; schema?: string; queryTimeoutMs?: number; onError?: (error: Error) => void } = {}
): Db {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: 5_000,
    ...(options.queryTimeoutMs ? { query_timeout: options.queryTimeoutMs } : {}),
    ...(options.schema ? { options: `-c search_path=${options.schema}` } : {}),
  });
  // An idle connection that drops emits "error" on the pool. Without a listener that ends the process.
  pool.on("error", (error) => options.onError?.(error));
  return pool;
}

/** A statement with its own time limit instead of the pool's. The driver supports this, but its types don't say so. */
export function within(ms: number, text: string, values?: unknown[]): pg.QueryConfig {
  const config: pg.QueryConfig & { query_timeout: number } = { text, query_timeout: ms, ...(values ? { values } : {}) };
  return config;
}

export const pgCode = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : null;

/** The constraint a unique violation names, or null for any other error. */
export const uniqueViolation = (error: unknown): string | null =>
  pgCode(error) === "23505" && typeof error === "object" && error !== null && "constraint" in error
    ? String(error.constraint)
    : null;

/** `read_only_sql_transaction`: a failover left us at a standby, or the host has stopped writes. It answers, but stores nothing. */
const READ_ONLY = "25006";

/** The database can't be written to: it is out of reach, shutting down or read-only. Trying again later can work. */
export function isOutage(error: unknown): boolean {
  const code = pgCode(error);
  if (code === null) return error instanceof Error && /terminat|timeout|ended|closed/i.test(error.message);
  return code === READ_ONLY || /^(?:08|57P|53)/.test(code) || /^(?:ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EHOST|ENET|EAI)/.test(code);
}

/** Transactions that had to run again. The lock order is meant to keep this at zero. */
export const transactionRetries = { count: 0 };

/** Runs `work` in one transaction. A deadlock or serialisation failure rolls back and runs it again. */
export async function transaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await db.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((failure: Error) => (broken = failure));
      const code = pgCode(error);
      if ((code !== "40P01" && code !== "40001") || attempt >= 4) throw error;
      transactionRetries.count++;
    } finally {
      client.release(broken);
    }
  }
}

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** Applies every new file in order. A file that changed after it was applied is an error, not a surprise. */
export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(MIGRATIONS)).filter((name) => /^\d{3}_\w+\.sql$/.test(name)).sort();
  return transaction(db, async (tx) => {
    // Two servers starting together take turns here.
    await tx.query(within(MIGRATION_TIMEOUT_MS, "SELECT pg_advisory_xact_lock(hashtext('duskchess migrations'))"));
    await tx.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    const { rows } = await tx.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations");
    const applied = new Map(rows.map((row) => [row.name, row.sha256]));
    const added: string[] = [];
    for (const name of files) {
      // Git may check the file out with Windows line endings.
      const sql = (await readFile(new URL(name, MIGRATIONS), "utf8")).replaceAll("\r\n", "\n");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      const before = applied.get(name);
      if (before === sha256) continue;
      if (before) throw new Error(`migration ${name} changed after it was applied`);
      await tx.query(within(MIGRATION_TIMEOUT_MS, sql));
      await tx.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [name, sha256]);
      added.push(name);
    }
    return added;
  });
}
