/** What the hourly clean-up deletes, what it keeps, and that no part of it can stop another. */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, migrate, type Db } from "../src/db.ts";
import { forgetOldSessions } from "../src/store.ts";
import { DATABASE_URL } from "./database-url.ts";
import { createSchema } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let db: Db;
beforeAll(async () => {
  schema = await createSchema();
  db = createDb(DATABASE_URL, { schema: schema.schema, max: 4 });
  await migrate(db);
});
afterAll(async () => {
  await db.end();
  await schema.drop();
});
beforeEach(() => db.query("TRUNCATE sessions, lobby_seeks, matches, user_reports, relayer_calls CASCADE"));

const DAY = 24;
type Row = { id: string };
const session = async (idleHours: number, change: Partial<{ handle: string; account: string; avatar: string }> = {}): Promise<string> => {
  const { rows } = await db.query<Row>(
    `INSERT INTO sessions (token_hash, handle, account, avatar, ip_hash, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, now() - interval '90 days', now() - $6 * interval '1 hour') RETURNING id`,
    [randomBytes(32), change.handle ?? "Guest 1234", change.account ?? null, change.avatar ?? null, randomBytes(32), idleHours]
  );
  return rows[0]!.id;
};
const table = async (creator: string, status: string, ageHours: number, joiner: string | null = null): Promise<string> => {
  const { rows } = await db.query<Row>(
    `INSERT INTO lobby_seeks (code, kind, visibility, status, creator_session_id, creator_ip_hash, creator_side, base_ms, increment_ms, joiner_session_id, created_at, expires_at)
     VALUES (upper(translate(substr(md5(random()::text), 1, 10), 'ilou', '1100')), 'CASUAL', 'PUBLIC', $2, $1, $3, 'WHITE', 180000, 0, $4, now() - $5 * interval '1 hour', now()) RETURNING id`,
    [creator, status, randomBytes(32), joiner, ageHours]
  );
  return rows[0]!.id;
};
const match = async (seek: string, white: string, black: string): Promise<string> => {
  const { rows } = await db.query<Row>(
    `INSERT INTO matches (seek_id, kind, base_ms, increment_ms, start_fen, white_session_id, black_session_id, phase, owner_epoch, white_ms, black_ms)
     VALUES ($1, 'CASUAL', 180000, 0, 'x', $2, $3, 'ABORTED', 1, 180000, 180000) RETURNING id`,
    [seek, white, black]
  );
  return rows[0]!.id;
};
const left = async (from: "sessions" | "lobby_seeks"): Promise<string[]> => (await db.query<Row>(`SELECT id FROM ${from}`)).rows.map((row) => row.id).sort();
const hashed = async (from: "sessions" | "lobby_seeks", column: string): Promise<string[]> =>
  (await db.query<Row>(`SELECT id FROM ${from} WHERE ${column} <> ''::bytea`)).rows.map((row) => row.id).sort();

describe("sessions", () => {
  it("of guests who never did anything go after a day, and everybody else's after 30", async () => {
    await session(25);
    await session(31 * DAY, { handle: "Moss", account: "a", avatar: "ent" });
    const kept = [
      await session(23),
      await session(25, { handle: "Moss" }),
      await session(25, { avatar: "ent" }),
      await session(25, { account: "b" }),
      await session(29 * DAY, { handle: "Guest 12345" }),
    ];
    await forgetOldSessions(db);
    expect(await left("sessions")).toEqual(kept.sort());
  });

  it("stay as long as a table, a game or a report points to them", async () => {
    const [creator, joiner, white, black, reporter] = [await session(40 * DAY), await session(40 * DAY), await session(40 * DAY), await session(40 * DAY), await session(40 * DAY)];
    const seek = await table(creator, "MATCHED", 40 * DAY, joiner);
    const game = await match(seek, white, black);
    await db.query("INSERT INTO user_reports (match_id, session_id) VALUES ($1, $2)", [game, reporter]);
    await forgetOldSessions(db);
    expect(await left("sessions")).toEqual([creator, joiner, white, black, reporter].sort());
    // Only the addresses are gone.
    expect(await hashed("sessions", "ip_hash")).toEqual([]);
    expect(await hashed("lobby_seeks", "creator_ip_hash")).toEqual([]);
  });
});

it("tables that nobody joined go after 30 days, and then their owners can as well", async () => {
  const owner = await session(40 * DAY);
  await table(owner, "CANCELLED", 31 * DAY);
  await table(owner, "EXPIRED", 31 * DAY);
  const player = await session(40 * DAY);
  const kept = [await table(player, "CANCELLED", 29 * DAY), await table(player, "MATCHED", 31 * DAY, await session(1))];
  // Its match was given up, and it still belongs to it.
  const aborted = await table(player, "CANCELLED", 31 * DAY);
  await match(aborted, player, await session(1));
  await forgetOldSessions(db);
  expect(await left("lobby_seeks")).toEqual([...kept, aborted].sort());
  expect(await left("sessions")).not.toContain(owner);
  expect(await hashed("lobby_seeks", "creator_ip_hash")).toEqual([kept[0]]);
});

it("works in steps of 500, and does 5,000 of each kind at a time", async () => {
  await db.query(
    `INSERT INTO sessions (token_hash, handle, ip_hash, last_seen_at)
     SELECT sha256(n::text::bytea), 'Guest 1234', sha256('ip'), now() - interval '2 days' FROM generate_series(1, 5600) n`
  );
  const sizes: number[] = [];
  const watched = { query: async (sql: string) => {
    const reply = await db.query(sql);
    if (sql.startsWith("DELETE FROM sessions")) sizes.push(reply.rowCount!);
    return reply;
  } } as unknown as Db;
  await forgetOldSessions(watched);
  expect(sizes).toEqual(Array(10).fill(500));
  expect(await left("sessions")).toHaveLength(600);
  await forgetOldSessions(watched);
  expect(sizes.slice(10)).toEqual([500, 100]);
});

it("clears the addresses whatever else goes wrong, and says what did", async () => {
  const [old, guest] = [await session(40 * DAY), await session(25)];
  const seek = await table(old, "CANCELLED", 40 * DAY);
  const failing = (what: RegExp) =>
    ({ query: (sql: string) => (what.test(sql) ? Promise.reject(new Error("canceling statement due to statement timeout")) : db.query(sql)) }) as unknown as Db;
  await expect(forgetOldSessions(failing(/^DELETE/))).rejects.toThrow("couldn't forget tables nobody joined, couldn't forget idle sessions, couldn't forget old calls of the gas account");
  expect(await hashed("sessions", "ip_hash")).toEqual([guest]);
  expect(await hashed("lobby_seeks", "creator_ip_hash")).toEqual([]);
  expect(await left("lobby_seeks")).toEqual([seek]);
  // And the other way round: one that can't be cleared keeps nothing from being deleted.
  await expect(forgetOldSessions(failing(/^UPDATE sessions/))).rejects.toThrow(/^couldn't forget the addresses of old sessions$/);
  expect([await left("lobby_seeks"), await left("sessions")]).toEqual([[], []]);
});

it("leaves out a row that somebody is using, and doesn't wait for it", async () => {
  const [busy, idle] = [await session(25), await session(25)];
  const other = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema.schema}` });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT 1 FROM sessions WHERE id = $1 FOR UPDATE", [busy]);
    await forgetOldSessions(db);
    expect(await left("sessions")).toEqual([busy]);
    expect(idle).not.toBe(busy);
    await other.query("COMMIT");
  } finally {
    await other.end();
  }
});

it("has an index for every column it has to look through", async () => {
  const { rows } = await db.query<{ name: string }>("SELECT indexname AS name FROM pg_indexes WHERE schemaname = $1 AND indexname LIKE 'idx%'", [schema.schema]);
  expect(rows.map((row) => row.name).sort()).toEqual([
    "idx_lobby_seeks_creator_session",
    "idx_lobby_seeks_joiner_session",
    "idx_lobby_seeks_open_expires",
    "idx_matches_black_session",
    "idx_matches_seek",
    "idx_matches_white_session",
    "idx_relayer_calls_submitted",
    "idx_sessions_last_seen",
    "idx_user_reports_session",
  ]);
  // Every foreign key to a table that rows are deleted from. Without an index PostgreSQL reads the whole other table for each row.
  const { rows: bare } = await db.query(
    `SELECT c.conrelid::regclass::text AS "table", a.attname AS "column" FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid IN ('sessions'::regclass, 'lobby_seeks'::regclass)
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]
                          AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = '(' || a.attname || ' IS NOT NULL)'))`
  );
  expect(bare).toEqual([]);
});
