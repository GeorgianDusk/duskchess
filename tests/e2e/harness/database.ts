/** One throwaway schema per test, and locks that stop the server at an exact point. */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { DATABASE_URL } from "../../../services/game-server/test/database-url.ts";

export type MatchRow = Readonly<{
  id: string;
  kind: "CASUAL" | "STAKED";
  phase: "READY_CHECK" | "FUNDING" | "LIVE" | "ENDED" | "ABORTED";
  ply: number;
  white_ms: number;
  black_ms: number;
  result: number | null;
  termination: number | null;
  transcript: Buffer | null;
  game_hash: Buffer | null;
  owner_epoch: string;
}>;

/** No step of the teardown waits longer than this, whatever a failed test has left behind. */
const PATIENCE_MS = 3_000;

/** Resolves with whether `work` was done in time. What becomes of it after that is nobody's business. */
async function inTime(work: Promise<unknown>, ms = PATIENCE_MS): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((done) => (timer = setTimeout(done, ms, false)));
  const done = work.then(
    () => true,
    () => false
  );
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
}

export class Database {
  readonly schema = `e2e_${randomBytes(6).toString("hex")}`;
  readonly #client = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${this.schema}` });
  /** Every lock that is still held, so none can outlive its test. */
  readonly #holds = new Set<Hold>();
  #closed: Promise<void> | null = null;

  async open(): Promise<void> {
    await this.#client.connect();
    await this.#client.query(`CREATE SCHEMA ${this.schema}`);
  }

  /** Lets go of everything a test still holds, for example because it failed first. */
  async releaseHolds(): Promise<void> {
    await Promise.all([...this.#holds].map((hold) => hold.release()));
  }

  close(): Promise<void> {
    return (this.#closed ??= (async () => {
      try {
        await this.releaseHolds();
        // A killed server's last statement may still be running. It gets a moment, and then it is ended.
        const drop = `DROP SCHEMA IF EXISTS ${this.schema} CASCADE`;
        await this.#client.query(`SET client_min_messages = warning; SET lock_timeout = ${PATIENCE_MS}`);
        await this.#client.query(drop).catch(async () => {
          await this.#client.query(
            `SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND l.pid <> pg_backend_pid()`,
            [this.schema]
          );
          await this.#client.query(drop);
        });
      } finally {
        await inTime(this.#client.end());
      }
    })());
  }
  /** For the server, which then sees only this schema. */
  get url(): string {
    const url = new URL(DATABASE_URL);
    url.searchParams.set("options", `-c search_path=${this.schema}`);
    return url.href;
  }

  async rows<T extends object>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await this.#client.query(sql, values)).rows as T[];
  }
  async one<T extends object>(sql: string, values: unknown[] = []): Promise<T> {
    const rows = await this.rows<T>(sql, values);
    if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}: ${sql}`);
    return rows[0]!;
  }
  match = (id: string): Promise<MatchRow> => this.one("SELECT * FROM matches WHERE id = $1", [id]);
  moves = (id: string): Promise<{ ply: number; uci: string; elapsed_ms: number; client_move_id: string }[]> =>
    this.rows("SELECT ply, uci, elapsed_ms, client_move_id FROM match_moves WHERE match_id = $1 ORDER BY ply", [id]);

  /** Locks the rows that `sql` selects. Whatever the server wants to do to them waits until `release`. */
  async hold(sql: string, values: unknown[]): Promise<Hold> {
    const client = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${this.schema} -c lock_timeout=10s` });
    // Its connection may be ended from here. That mustn't end the test's process.
    client.on("error", () => {});
    let pid: number;
    try {
      await client.connect();
      pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await client.query("BEGIN");
      const { rowCount } = await client.query(sql, values);
      if (!rowCount) throw new Error(`nothing to lock: ${sql}`);
    } catch (error) {
      await inTime(client.end());
      throw error;
    }

    const waiting = async (): Promise<number[]> => {
      const blocked = await this.rows<{ pid: number; by: number[] }>(
        "SELECT pid, pg_blocking_pids(pid) AS by FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
      );
      // The second in a queue is blocked by the first one, not by us.
      const ours = new Set([pid]);
      for (let before = 0; before !== ours.size; ) {
        before = ours.size;
        for (const { pid: each, by } of blocked) if (by.some((other) => ours.has(other))) ours.add(each);
      }
      ours.delete(pid);
      return [...ours];
    };
    let released: Promise<void> | null = null;
    const hold: Hold = {
      pid,
      waiting,
      /** Ends the statements that wait, so they change nothing, as if they had never reached the database. */
      cancelWaiting: async () => {
        for (const each of await waiting()) await this.rows("SELECT pg_terminate_backend($1)", [each]);
      },
      /** Twice is once. If the connection doesn't answer any more, the database ends it, and the lock with it. */
      release: () =>
        (released ??= (async () => {
          if (!(await inTime(client.query("ROLLBACK")))) await this.rows("SELECT pg_terminate_backend($1)", [pid]);
          await inTime(client.end());
          this.#holds.delete(hold);
        })()),
    };
    this.#holds.add(hold);
    return hold;
  }
}
export type Hold = Readonly<{ pid: number; waiting(): Promise<number[]>; cancelWaiting(): Promise<void>; release(): Promise<void> }>;
