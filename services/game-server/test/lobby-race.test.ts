/** Races against a real PostgreSQL. Everything here goes straight to the store, so nothing in memory can help. */
import type { ErrorCode } from "@duskchess/protocol";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, migrate, transactionRetries, type Db } from "../src/db.ts";
import { Game, STANDARD_FEN, type PreparedMove } from "../src/rules.ts";
import {
  bindAccount,
  cancelSeek,
  claimSeat,
  commitMove,
  createSeek,
  createSession,
  endMatch,
  expireSeeks,
  FencedError,
  heartbeat,
  loadMatch,
  loadMoves,
  newCode,
  Refused,
  saveDrawOffers,
  takeOver,
  touchSessions,
  type NewSeek,
  type SessionRow,
} from "../src/store.ts";
import { DATABASE_URL } from "./database-url.ts";
import { createSchema } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let db: Db;
let epoch: bigint;

beforeAll(async () => {
  schema = await createSchema();
  // More connections than a server uses, so the statements really do overlap.
  db = createDb(DATABASE_URL, { schema: schema.schema, max: 25 });
  await migrate(db);
});
beforeEach(async () => {
  ({ epoch } = await takeOver(db));
});
afterEach(() => {
  // A deadlock would be retried and hidden, so count them.
  expect(transactionRetries.count).toBe(0);
});
afterAll(async () => {
  await db.end();
  await schema.drop();
});

const visitor = async (account?: string): Promise<SessionRow> => {
  const session = await createSession(db, randomBytes(32), randomBytes(32));
  if (!account) return session;
  await bindAccount(db, session.id, account, randomBytes(32));
  return { ...session, account };
};
const visitors = (n: number): Promise<SessionRow[]> => Promise.all(Array.from({ length: n }, () => visitor()));
const open = (session: SessionRow, change: Partial<NewSeek> = {}) =>
  createSeek(db, {
    sessionId: session.id,
    ipHash: randomBytes(32),
    kind: "CASUAL",
    visibility: "PUBLIC",
    side: "RANDOM",
    baseMs: 180_000,
    incrementMs: 0,
    stakeLux: 0n,
    ...change,
  });
const claim = (seekId: string, joiner: SessionRow, publicStakedEnabled = false) =>
  claimSeat(db, { seekId, joinerId: joiner.id, epoch, publicStakedEnabled });
const STAKED = { kind: "STAKED", stakeLux: 1_000_000_000n } as const;

/** Settles everything. Only refusals count as losing: a deadlock or any other error fails the test. */
async function outcomes<T>(attempts: Promise<T>[]): Promise<{ won: T[]; lost: ErrorCode[] }> {
  const won: T[] = [];
  const lost: ErrorCode[] = [];
  for (const result of await Promise.allSettled(attempts)) {
    if (result.status === "fulfilled") won.push(result.value);
    else if (result.reason instanceof Refused) lost.push(result.reason.code);
    else throw result.reason;
  }
  return { won, lost };
}
const code = async (attempt: Promise<unknown>): Promise<ErrorCode | "won"> => {
  const { lost } = await outcomes([attempt]);
  return lost[0] ?? "won";
};

/** The two invariants no race may break. */
async function expectNoDoubleSeats(): Promise<void> {
  const { rows } = await db.query(
    `SELECT s.id FROM sessions s JOIN matches m ON s.id IN (m.white_session_id, m.black_session_id)
      WHERE m.phase IN ('READY_CHECK','FUNDING','LIVE') GROUP BY s.id, s.active_match_id
     HAVING COUNT(*) > 1 OR s.active_match_id IS NULL`
  );
  expect(rows).toEqual([]);
  const { rows: seeks } = await db.query("SELECT seek_id FROM matches WHERE phase <> 'ABORTED' GROUP BY seek_id HAVING COUNT(*) > 1");
  expect(seeks).toEqual([]);
}

describe("claiming a seat", () => {
  it("gives one table to exactly one of 100 people who join it together", async () => {
    const [creator, ...joiners] = await visitors(101);
    const seek = await open(creator!);
    const { won, lost } = await outcomes(joiners.map((joiner) => claim(seek.id, joiner)));
    expect(won).toHaveLength(1);
    expect(lost).toEqual(Array(99).fill("SEEK_GONE"));
    await expectNoDoubleSeats();
    const match = (await loadMatch(db, won[0]!.matchId))!;
    expect(match).toMatchObject({ phase: "LIVE", kind: "CASUAL", start_fen: STANDARD_FEN, white_ms: 180_000, white_account: null });
    expect(match.started_at).not.toBeNull();
  });

  it("survives 150 pairs who join each other at the same moment", async () => {
    for (let round = 0; round < 3; round++) {
      const people = await visitors(100);
      const seeks = await Promise.all(people.map((p) => open(p)));
      const attempts = people.map((p, i) => claim(seeks[i ^ 1]!.id, p));
      const { won, lost } = await outcomes(attempts);
      expect(won).toHaveLength(50);
      expect(lost).toHaveLength(50);
      expect(lost.every((c) => c === "ALREADY_IN_MATCH" || c === "SEEK_GONE")).toBe(true);
    }
    await expectNoDoubleSeats();
  });

  it("never seats someone twice when their table is joined while they join another", async () => {
    // Each round is a chain: 1 joins 2's table while 2 joins 3's, and so on round a ring of 12.
    for (let round = 0; round < 12; round++) {
      const ring = await visitors(12);
      const seeks = await Promise.all(ring.map((p) => open(p)));
      const { won } = await outcomes(ring.map((p, i) => claim(seeks[(i + 1) % ring.length]!.id, p)));
      expect(won.length).toBeGreaterThanOrEqual(1);
      expect(won.length).toBeLessThanOrEqual(6);
    }
    await expectNoDoubleSeats();
  });

  it("closes the joiner's own table, and nobody can join that one", async () => {
    const [a, b, c] = await visitors(3);
    const [target, own] = [await open(a!), await open(b!)];
    const { cancelled } = await claim(target.id, b!);
    expect(cancelled).toEqual([{ id: own.id, version: 2 }]);
    expect(await code(claim(own.id, c!))).toBe("SEEK_GONE");
  });

  it("refuses your own table, a missing one, an expired one and a cancelled one", async () => {
    const [a, b] = await visitors(2);
    const seek = await open(a!);
    expect(await code(claim(seek.id, a!))).toBe("SEEK_GONE");
    expect(await code(claim(randomUUID(), b!))).toBe("SEEK_GONE");
    await db.query("UPDATE lobby_seeks SET expires_at = now() WHERE id = $1", [seek.id]);
    expect(await code(claim(seek.id, b!))).toBe("SEEK_GONE");
    const second = await open(a!);
    await cancelSeek(db, second.id, a!.id);
    expect(await code(claim(second.id, b!))).toBe("SEEK_GONE");
  });

  it("refuses a player who is in a game already", async () => {
    const [a, b, c] = await visitors(3);
    await claim((await open(a!)).id, b!);
    expect(await code(claim((await open(c!)).id, b!))).toBe("ALREADY_IN_MATCH");
    expect(await code(open(a!))).toBe("ALREADY_IN_MATCH");
  });

  it("seats people on the side the creator chose, and on both sides at random", async () => {
    for (const side of ["WHITE", "BLACK"] as const) {
      const [a, b] = await visitors(2);
      const { matchId } = await claim((await open(a!, { side })).id, b!);
      const match = (await loadMatch(db, matchId))!;
      expect(side === "WHITE" ? match.white_session_id : match.black_session_id).toBe(a!.id);
    }
    const colours = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const [a, b] = await visitors(2);
        const { matchId } = await claim((await open(a!)).id, b!);
        return (await loadMatch(db, matchId))!.white_session_id === a!.id;
      })
    );
    expect(new Set(colours).size).toBe(2);
  });

  it("runs next to the sweep, heartbeats and people opening tables, without a deadlock", async () => {
    const people = await visitors(60);
    const seeks = await Promise.all(people.slice(0, 30).map((p) => open(p)));
    await db.query("UPDATE lobby_seeks SET expires_at = now() WHERE id = ANY($1::uuid[])", [seeks.slice(0, 8).map((s) => s.id)]);
    const ids = people.map((p) => p.id);
    const { won } = await outcomes<unknown>([
      ...people.slice(30).map((p, i) => claim(seeks[i]!.id, p)),
      ...people.slice(0, 30).map((p) => open(p)),
      ...Array.from({ length: 10 }, () => expireSeeks(db)),
      ...Array.from({ length: 10 }, () => touchSessions(db, [...ids].reverse())),
      ...Array.from({ length: 5 }, () => heartbeat(db, epoch)),
    ]);
    expect(won.length).toBeGreaterThanOrEqual(22 + 25);
    await expectNoDoubleSeats();
  });
});

describe("one open table each", () => {
  it("per session, per address and per account, even when they race", async () => {
    const [a] = await visitors(1);
    const session = await outcomes(Array.from({ length: 10 }, () => open(a!)));
    expect([session.won.length, new Set(session.lost)]).toEqual([1, new Set(["SEEK_LIMIT"])]);

    const ipHash = randomBytes(32);
    const address = await outcomes((await visitors(10)).map((p) => open(p, { ipHash })));
    expect([address.won.length, new Set(address.lost)]).toEqual([1, new Set(["SEEK_LIMIT"])]);

    const account = `account-${randomUUID()}`;
    const same = await Promise.all(Array.from({ length: 10 }, () => visitor(account)));
    const accounts = await outcomes(same.map((p) => open(p)));
    expect([accounts.won.length, new Set(accounts.lost)]).toEqual([1, new Set(["SEEK_LIMIT"])]);
  });

  it("frees the place once a table has expired, before any sweep", async () => {
    const [a] = await visitors(1);
    const first = await open(a!);
    await db.query("UPDATE lobby_seeks SET expires_at = now() - interval '1 s' WHERE id = $1", [first.id]);
    const second = await open(a!);
    expect(second.id).not.toBe(first.id);
    expect(await expireSeeks(db)).toEqual([]);
  });

  it("sweeps each expired table once, however many sweeps run", async () => {
    const people = await visitors(20);
    await Promise.all(people.map((p) => open(p)));
    await db.query("UPDATE lobby_seeks SET expires_at = now() WHERE status = 'OPEN'");
    const swept = (await Promise.all(Array.from({ length: 8 }, () => expireSeeks(db)))).flat();
    expect(new Set(swept.map((s) => s.id)).size).toBe(swept.length);
    expect(swept.length).toBeGreaterThanOrEqual(20);
  });

  it("makes codes in Crockford Base32", () => {
    const codes = Array.from({ length: 2_000 }, newCode);
    expect(codes.every((c) => /^[0-9A-HJKMNP-TV-Z]{10}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBe(2_000);
    expect(new Set(codes.join("")).size).toBe(32);
  });
});

describe("staked tables", () => {
  it("can't be claimed in public while the flag is off, whoever asks", async () => {
    const [creator, joiner] = [await visitor("creator-1"), await visitor("joiner-1")];
    const seek = await open(creator, STAKED);
    expect(await code(claim(seek.id, joiner, false))).toBe("PUBLIC_STAKED_DISABLED");
    const { matchId } = await claim(seek.id, joiner, true);
    expect(await loadMatch(db, matchId)).toMatchObject({ phase: "READY_CHECK", started_at: null, stake_lux: "1000000000" });
  });

  it("can be claimed in private while the flag is off", async () => {
    const seek = await open(await visitor("creator-2"), { ...STAKED, visibility: "PRIVATE" });
    expect(await code(claim(seek.id, await visitor("joiner-2"), false))).toBe("won");
  });

  it("need a wallet on both sides, and two different ones", async () => {
    expect(await code(open(await visitor(), STAKED))).toBe("WALLET_REQUIRED");
    const seek = await open(await visitor("creator-3"), { ...STAKED, visibility: "PRIVATE" });
    expect(await code(claim(seek.id, await visitor()))).toBe("WALLET_REQUIRED");
    expect(await code(claim(seek.id, await visitor("creator-3")))).toBe("SEEK_GONE");
  });

  it("close when their owner logs in with another account", async () => {
    const creator = await visitor("creator-4");
    const seek = await open(creator, { ...STAKED, visibility: "PRIVATE" });
    expect(await bindAccount(db, creator.id, "creator-4", randomBytes(32))).toEqual([]);
    expect(await bindAccount(db, creator.id, "creator-4b", randomBytes(32))).toEqual([{ id: seek.id, version: 2 }]);
  });
});

describe("a login with a casual table open", () => {
  const accountOf = async (seekId: string) =>
    (await db.query("SELECT creator_account, status, version FROM lobby_seeks WHERE id = $1", [seekId])).rows[0] as { creator_account: string | null; status: string; version: number };

  it("moves the table to the new account, so the old one doesn't block anybody", async () => {
    const [old, now] = [`old-${randomUUID()}`, `now-${randomUUID()}`];
    const guest = await visitor(old);
    const seek = await open(guest);
    expect(await bindAccount(db, guest.id, now, randomBytes(32))).toEqual([]);
    expect(await accountOf(seek.id)).toEqual({ creator_account: now, status: "OPEN", version: 1 });
    // Whoever has the old account now can open a table, and the new one has its one table already.
    expect(await code(open(await visitor(old)))).toBe("won");
    expect(await code(open(await visitor(now)))).toBe("SEEK_LIMIT");
  });

  it("closes it if the account has a table somewhere else, and the login works all the same", async () => {
    const account = `both-${randomUUID()}`;
    const elsewhere = await open(await visitor(account));
    const guest = await visitor();
    const seek = await open(guest);
    expect(await bindAccount(db, guest.id, account, randomBytes(32))).toEqual([{ id: seek.id, version: 2 }]);
    expect(await accountOf(seek.id)).toMatchObject({ status: "CANCELLED" });
    expect(await accountOf(elsewhere.id)).toMatchObject({ status: "OPEN", creator_account: account });
    expect((await db.query("SELECT account FROM sessions WHERE id = $1", [guest.id])).rows).toEqual([{ account }]);
  });

  it("leaves one table when ten sessions log in to one account together", async () => {
    const account = `many-${randomUUID()}`;
    const guests = await visitors(10);
    await Promise.all(guests.map((g) => open(g)));
    const closed = (await Promise.all(guests.map((g) => bindAccount(db, g.id, account, randomBytes(32))))).flat();
    expect(closed).toHaveLength(9);
    const { rows } = await db.query("SELECT status FROM lobby_seeks WHERE creator_account = $1", [account]);
    expect(rows).toEqual([{ status: "OPEN" }]);
  });
});

describe("moves and ownership", () => {
  const live = async (): Promise<{ matchId: string; game: Game }> => {
    const [a, b] = await visitors(2);
    const { matchId } = await claim((await open(a!)).id, b!);
    const row = (await loadMatch(db, matchId))!;
    const game = new Game({ startFen: row.start_fen, baseMs: row.base_ms, incrementMs: 0, startedAtMs: row.started_at!.getTime(), serverMatchId: matchId });
    return { matchId, game };
  };
  const commit = (matchId: string, move: PreparedMove, at = epoch, clientMoveId: string = randomUUID()) =>
    commitMove(db, { ...move, matchId, epoch: at, clientMoveId });

  it("stores one of 20 moves that arrive for the same ply", async () => {
    const { matchId, game } = await live();
    const moves = ["e2e4", "d2d4", "g1f3", "c2c4"].map((uci) => game.prepare(uci, 5)!);
    const stored = await Promise.all(Array.from({ length: 20 }, (_, i) => commit(matchId, moves[i % 4]!)));
    expect(stored.filter(Boolean)).toHaveLength(1);
    expect(await loadMoves(db, matchId)).toHaveLength(1);
    expect(await loadMatch(db, matchId)).toMatchObject({ ply: 1 });
  });

  it("stores the move and the clocks together", async () => {
    const { matchId, game } = await live();
    for (const [uci, used] of [["e2e4", 1_000], ["e7e5", 2_000], ["g1f3", 3_000]] as const) {
      const next = game.prepare(uci, used)!;
      expect(await commit(matchId, next)).toBe(true);
      game.play(next);
    }
    expect(await loadMatch(db, matchId)).toMatchObject({ ply: 3, white_ms: 177_000, black_ms: 180_000 });
    expect((await loadMoves(db, matchId)).map((m) => [m.ply, m.san, m.elapsed_ms, m.clock_ms])).toEqual([
      [1, "e4", 1_000, 180_000],
      [2, "e5", 2_000, 180_000],
      [3, "Nf3", 3_000, 177_000],
    ]);
  });

  it("says when a move was really stored, however long the database took over it", async () => {
    const { matchId, game } = await live();
    // Something holds the row, as a slow database would.
    const slow = await db.connect();
    await slow.query("BEGIN");
    await slow.query("SELECT 1 FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
    const stored = commit(matchId, game.prepare("e2e4", 5)!);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const { rows } = await slow.query<{ at: Date }>("SELECT clock_timestamp() AS at");
    await slow.query("COMMIT");
    slow.release();
    expect(await stored).toBe(true);
    // Spectators would otherwise see it 0.7 s early after a restart.
    expect((await loadMoves(db, matchId))[0]!.received_at.getTime()).toBeGreaterThanOrEqual(rows[0]!.at.getTime());
  });

  it("counts draw offers for the owner of a running game only, and three at most", async () => {
    const { matchId } = await live();
    const offers = async () => {
      const { white_draw_offers: white, black_draw_offers: black } = (await loadMatch(db, matchId))!;
      return [white, black];
    };
    expect(await offers()).toEqual([0, 0]);
    // Asked twice, as after a lost answer.
    for (let i = 0; i < 2; i++) await saveDrawOffers(db, matchId, epoch, "black", 2);
    expect(await offers()).toEqual([0, 2]);
    await expect(saveDrawOffers(db, matchId, epoch - 1n, "white", 1)).rejects.toBeInstanceOf(FencedError);
    await expect(saveDrawOffers(db, matchId, epoch, "white", 4)).rejects.toMatchObject({ code: "23514" });
    expect(await offers()).toEqual([0, 2]);
  });

  it("keeps one client move ID to one move", async () => {
    const { matchId, game } = await live();
    const id = randomUUID();
    const first = game.prepare("e2e4", 5)!;
    expect(await commit(matchId, first, epoch, id)).toBe(true);
    expect(await commit(matchId, first, epoch, id)).toBe(false);
    game.play(first);
    await expect(commit(matchId, game.prepare("e7e5", 5)!, epoch, id)).rejects.toMatchObject({ code: "23505" });
    // The failed insert took its clock update back with it.
    expect(await loadMatch(db, matchId)).toMatchObject({ ply: 1 });
  });

  it("lets a process that was replaced write nothing at all", async () => {
    const { matchId, game } = await live();
    const old = epoch;
    const next = await takeOver(db);
    expect(next.epoch).toBe(old + 1n);
    const move = game.prepare("e2e4", 5)!;
    expect(await commit(matchId, move, old)).toBe(false);
    const { record, gameHash } = game.finish({ result: 4, termination: 13 }, 0);
    const ended = { matchId, ply: 0, end: { result: 4, termination: 13 } as const, record, gameHash, outageMarginBlocks: 2_160 };
    await expect(endMatch(db, { ...ended, epoch: old })).rejects.toBeInstanceOf(FencedError);
    const [a, b] = await visitors(2);
    expect(await code(claimSeat(db, { seekId: (await open(a!)).id, joinerId: b!.id, epoch: old, publicStakedEnabled: false }))).toBe("SERVER_RESTARTING");
    expect(await heartbeat(db, old)).toBe(false);
    expect(await loadMatch(db, matchId)).toMatchObject({ phase: "LIVE", ply: 0 });

    expect(await commit(matchId, move, next.epoch)).toBe(true);
    expect(await heartbeat(db, next.epoch)).toBe(true);
    epoch = next.epoch;
  });

  it("never leaves a match behind that the new owner doesn't know about", async () => {
    // Claims under the old epoch race the takeover. Each one is refused, or taken over with the rest.
    for (let round = 0; round < 5; round++) {
      const people = await visitors(20);
      const seeks = await Promise.all(people.slice(0, 10).map((p) => open(p)));
      const claims = people.slice(10).map((p, i) => claim(seeks[i]!.id, p));
      const [{ lost }, next] = await Promise.all([outcomes(claims), takeOver(db)]);
      expect(lost.every((c) => c === "SERVER_RESTARTING")).toBe(true);
      const { rows } = await db.query("SELECT id FROM matches WHERE phase = 'LIVE' AND owner_epoch <> $1", [next.epoch]);
      expect(rows).toEqual([]);
      epoch = next.epoch;
    }
  });

  it("ends a game once, frees both players and queues the engine check, and may be asked again", async () => {
    const { matchId, game } = await live();
    const end = { result: 2, termination: 2 } as const;
    const { record, gameHash } = game.finish(end, 1_500);
    const ended = { matchId, epoch, ply: 0, end, record, gameHash, outageMarginBlocks: 2_160 };
    await Promise.all([endMatch(db, ended), endMatch(db, ended), endMatch(db, ended)]);
    const match = (await loadMatch(db, matchId))!;
    expect(match).toMatchObject({ phase: "ENDED", result: 2, termination: 2 });
    expect(match.game_hash!.toString("hex")).toBe(gameHash);
    const { rows } = await db.query("SELECT active_match_id FROM sessions WHERE id = ANY($1::uuid[])", [[match.white_session_id, match.black_session_id]]);
    expect(rows).toEqual([{ active_match_id: null }, { active_match_id: null }]);
    expect((await db.query("SELECT status FROM anticheat_reports WHERE match_id = $1", [matchId])).rows).toEqual([{ status: "QUEUED" }]);
    const other = game.finish({ result: 1, termination: 2 }, 1_500);
    await expect(endMatch(db, { ...ended, end: { result: 1, termination: 2 }, ...other })).rejects.toBeInstanceOf(FencedError);
  });
});

describe("the schema itself", () => {
  it("applies once, and notices a migration that changed afterwards", async () => {
    expect(await migrate(db)).toEqual([]);
    await db.query("UPDATE schema_migrations SET sha256 = 'x' WHERE name = '001_init.sql'");
    await expect(migrate(db)).rejects.toThrow(/001_init.sql changed/);
    const { rows } = await db.query("SELECT conname FROM pg_constraint WHERE conrelid = 'lobby_seeks'::regclass AND contype = 'c'");
    expect(rows.length).toBeGreaterThanOrEqual(8);
  });

  it("holds only the five time controls", async () => {
    const [a] = await visitors(1);
    await expect(open(a!, { baseMs: 180_000, incrementMs: 2_000 })).rejects.toMatchObject({ code: "23514" });
    for (const [baseMs, incrementMs] of [[60_000, 0], [120_000, 1_000], [180_000, 0], [300_000, 0], [600_000, 0]] as const) {
      const seek = await open(a!, { baseMs, incrementMs });
      await cancelSeek(db, seek.id, a!.id);
    }
  });

  it("refuses a void that no engine flag backs", async () => {
    const { rows } = await db.query("SELECT match_id FROM anticheat_reports LIMIT 1");
    for (const decision of ["MANUAL_VOID", "TIMEOUT_VOID"]) {
      const update = db.query("UPDATE anticheat_reports SET decision = $2, user_reports = 500 WHERE match_id = $1", [rows[0].match_id, decision]);
      await expect(update).rejects.toMatchObject({ code: "23514" });
    }
  });
});
