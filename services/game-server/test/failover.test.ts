/** Failover, around K11: a standby that only reads, moves that wait for the database, and results it refuses. */
import { TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOutage } from "../src/db.ts";
import { type Client, createSchema, MATE, outage, play, seat, standby, startTestServer, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
beforeEach(async () => {
  schema = await createSchema();
  server = await startTestServer(schema.schema);
});
afterEach(async () => {
  await server.stop();
  await schema.drop();
});

const state = async (client: Client, matchId: string) => {
  const from = client.mark;
  await client.send("match.state", { matchId });
  return (await client.on("match.state", (d) => d.matchId === matchId, from)).d;
};
const ended = async (client: Client) => (await client.on("match.state", (d) => d.end !== null)).d;
const rowOf = async (matchId: string) => (await schema.admin.query("SELECT phase, ply, result, termination FROM matches WHERE id = $1", [matchId])).rows[0];
/** Longer than the heartbeat. */
const BEAT = 5_200;
const PAUSED = { phase: "LIVE", end: null, pausedByServer: true, clocks: { running: null } };

describe("a database that only reads (25006)", () => {
  it("is an outage, in PostgreSQL's own words", async () => {
    const back = standby(server);
    expect((await server.db.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
    const refusal = await server.db.query("UPDATE server_epoch SET epoch = epoch").catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "25006" });
    expect(isOutage(refusal)).toBe(true);
    // Other mistakes in the same class are ours, and waiting doesn't mend them.
    expect(isOutage(Object.assign(new Error("no active transaction"), { code: "25P01" }))).toBe(false);
    back();
    await server.db.query("UPDATE server_epoch SET epoch = epoch");
  });

  it("for 20 s pauses the clocks, doesn't strand the game whose flag fell, and lets it go on once it can write", async () => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await play(white, black, matchId, "e2e4 e7e5");
    const other = await seat(server);
    await play(other.white, other.black, other.matchId, "d2d4 d7d5");
    await server.clock.advance(58_800);
    const back = standby(server);
    // White's minute runs out, and that can't be stored.
    await server.clock.advance(1_500);
    expect((await black.on("match.state", (d) => d.pausedByServer)).d).toMatchObject(PAUSED);
    const marks = [white, other.white].map((client) => [client, client.mark] as const);
    await server.clock.advance(18_500);
    // Every read has worked all along, and that starts no clock, not even for a moment.
    for (const [client, mark] of marks) expect(client.log.slice(mark).filter((m) => m.t === "match.state" && !m.d.pausedByServer)).toEqual([]);
    for (const [client, id] of [[white, matchId], [other.white, other.matchId]] as const) expect(await state(client, id)).toMatchObject(PAUSED);
    await expect(white.move(matchId, 3, "g1f3")).rejects.toThrow("SERVER_RESTARTING");
    expect(await rowOf(matchId)).toMatchObject({ phase: "LIVE", ply: 2 });

    back();
    const from = white.mark;
    await server.clock.advance(BEAT);
    const { d } = await white.on("match.state", (s) => s.matchId === matchId && !s.pausedByServer, from);
    expect(d).toMatchObject({ phase: "LIVE", end: null, clocks: { running: "white" } });
    await play(white, black, matchId, "g1f3 b8c6", 3);
    await black.send("match.resign", { matchId });
    expect((await ended(white)).end).toMatchObject({ result: 1, termination: T.RESIGNATION });
    expect(white.closed).toBeNull();
  }, 40_000);

  it("holds a move back until it can be stored, and charges nobody for that", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const back = standby(server);
    const sent = white.move(matchId, 3, "g1f3");
    await black.on("match.state", (d) => d.pausedByServer);
    await server.clock.advance(30_000);
    expect(black.last("match.move")!.d.ply).toBe(2);
    back();
    await server.clock.advance(3_000);
    await sent;
    const { clocks } = (await black.on("match.move", (d) => d.ply === 3)).d;
    expect(clocks).toMatchObject({ black: 180_000, running: "black" });
    expect(clocks.white).toBeGreaterThan(178_000);
  }, 40_000);

  it("for more than 120 s voids the game, as any other outage does", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const back = standby(server);
    await server.clock.advance(130_000);
    expect(await state(white, matchId)).toMatchObject(PAUSED);
    back();
    await server.clock.advance(BEAT);
    expect((await ended(black)).end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
  }, 40_000);

  it("reports database unhealthy (503) on /healthz even while the standby answers reads", async () => {
    const okBefore = await fetch(`${server.url}/healthz`);
    expect(okBefore.status).toBe(200);
    expect(await okBefore.json()).toMatchObject({ ok: true, database: "ok" });

    const back = standby(server);
    await server.clock.advance(BEAT);
    const during = await fetch(`${server.url}/healthz`);
    expect(during.status).toBe(503);
    expect(await during.json()).toMatchObject({ ok: false, database: "not answering" });

    back();
    await server.clock.advance(BEAT);
    // The test clock starts the write heartbeat, but the PostgreSQL response can still be in flight.
    await expect.poll(async () => {
      const after = await fetch(`${server.url}/healthz`);
      return { status: after.status, health: await after.json() };
    }).toMatchObject({ status: 200, health: { ok: true, database: "ok" } });
  }, 30_000);
});

describe("a move that waits for the database", () => {
  it("55 s with the opponent away doesn't cost the opponent the game", async () => {
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await black.leave();
    const back = outage(server);
    const sent = white.move(matchId, 3, "g1f3");
    await white.on("match.state", (d) => d.pausedByServer);
    // Longer than the 45 s after which someone who is away loses.
    await server.clock.advance(55_000);
    back();
    await server.clock.advance(3_000);
    await sent;
    expect((await white.on("match.move", (d) => d.ply === 3)).d.clocks).toMatchObject({ black: 180_000, running: "black" });
    // The 45 s begin with the move that everyone can see now, and not when Black left.
    await server.clock.advance(38_000);
    expect(await state(white, matchId)).toMatchObject({ phase: "LIVE", end: null, pausedByServer: false, opponentOnline: false });
    await server.clock.advance(8_000);
    expect((await ended(white)).end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
    const { body } = await white.http("GET", `/api/matches/${matchId}/record`);
    const replay = verifyRecordReplay(Buffer.from(body.record, "base64"));
    expect(replay).toMatchObject({ ok: true, record: { termination: T.ABANDONMENT } });
    expect(replay.ok && replay.record.tailMs).toBeGreaterThan(44_000);
  }, 40_000);

  /**
   * Fails every statement until `backAfterMs` after the first move that failed. The heartbeat fails until the very end,
   * so only the waiting move can notice that the database is back. Resolves with what the mating move got for an answer.
   */
  const mateDuring = async (backAfterMs: number) => {
    const { white, black, matchId } = await seat(server);
    const moves = MATE.split(" ");
    await play(white, black, matchId, moves.slice(0, 6).join(" "));
    const { clock } = server;
    const db = server.db as unknown as { query: (...args: unknown[]) => Promise<unknown>; connect: (...args: unknown[]) => Promise<unknown> };
    const { query, connect } = db;
    const attempts: number[] = [];
    let began: bigint | null = null;
    let heartbeats = false;
    const refused = () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const since = () => Number(clock.nowNs() - began!) / 1e6;
    db.query = (...args) => {
      const text = typeof args[0] === "string" ? args[0] : String((args[0] as { text: string }).text);
      if (text.includes("server_heartbeat")) return heartbeats ? query.apply(db, args) : refused();
      if (text.includes("INSERT INTO match_moves")) {
        began ??= clock.nowNs();
        attempts.push(since());
      }
      return began === null || since() >= backAfterMs ? query.apply(db, args) : refused();
    };
    db.connect = (...args) => (typeof args[0] === "function" || began === null || since() >= backAfterMs ? connect.apply(db, args) : refused());
    const answer = white.move(matchId, 7, moves[6]!).then(
      () => "ack",
      (error: Error) => error.message
    );
    await expect.poll(() => attempts.length).toBe(1);
    await clock.advance(backAfterMs - 4_000);
    while (since() < backAfterMs + 4_000) await clock.advance(100);
    heartbeats = true;
    await clock.advance(BEAT);
    return { white, black, matchId, attempts, answer: await answer };
  };

  it("isn't tried again after 120 s, although the database is back by then and the move was mate", async () => {
    // Attempts come 2 s apart. The last one that fails is before 120 s, and the next would be after it.
    const { white, matchId, attempts, answer } = await mateDuring(120_100);
    expect(attempts.at(-1)).toBeLessThanOrEqual(120_000);
    expect(attempts.at(-1)).toBeGreaterThan(117_500);
    expect(answer).toBe("MATCH_OVER");
    expect(await ended(white)).toMatchObject({ ply: 6, end: { result: 4, termination: T.SERVER_ABORT } });
    expect(await rowOf(matchId)).toEqual({ phase: "ENDED", ply: 6, result: 4, termination: T.SERVER_ABORT });
    expect((await schema.admin.query("SELECT 1 FROM match_moves WHERE match_id = $1", [matchId])).rowCount).toBe(6);
  }, 40_000);

  it("counts if it goes through before that", async () => {
    const { black, matchId, answer } = await mateDuring(100_000);
    expect(answer).toBe("ack");
    expect(await ended(black)).toMatchObject({ ply: 7, end: { result: 1, termination: T.CHECKMATE } });
    expect(await rowOf(matchId)).toMatchObject({ phase: "ENDED", ply: 7 });
  }, 40_000);
});

describe("a result that the database refuses, although it is there", () => {
  const refuse = () =>
    schema.admin.query(
      `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not today'; END $$;
       CREATE TRIGGER refuse BEFORE UPDATE ON matches FOR EACH ROW WHEN (NEW.phase = 'ENDED') EXECUTE FUNCTION refuse()`
    );
  const allow = () => schema.admin.query("DROP TRIGGER refuse ON matches");

  it.each([
    ["mate", MATE, null, { result: 1, termination: T.CHECKMATE }],
    ["a flag", "e2e4 e7e5", (c: Client[]) => c[0]!.url && server.clock.advance(61_000), { result: 2, termination: T.TIMEOUT }],
    [
      "a resignation",
      "e2e4 e7e5",
      async ([, black]: Client[], matchId: string) => void (await expect(black!.send("match.resign", { matchId })).rejects.toThrow("SERVER_RESTARTING")),
      { result: 1, termination: T.RESIGNATION },
    ],
  ])("is kept and stored later: %s", async (_, moves, finish, end) => {
    const { white, black, matchId } = await seat(server, { time: "1+0" });
    await refuse();
    await play(white, black, matchId, moves);
    await finish?.([white, black], matchId);
    // Decided, so nobody can play on. Not stored, so nobody is told that it is over.
    expect((await white.on("match.state", (d) => d.pausedByServer)).d).toMatchObject(PAUSED);
    await expect(white.move(matchId, 9, "a2a3")).rejects.toThrow("SERVER_RESTARTING");
    // Coming back to the board doesn't start it again either.
    await black.leave();
    await black.connect();
    await server.clock.advance(5_000);
    expect(await state(white, matchId)).toMatchObject(PAUSED);
    expect(await rowOf(matchId)).toMatchObject({ phase: "LIVE", result: null });
    await allow();
    await server.clock.advance(65_000);
    expect((await ended(black)).end).toMatchObject(end);
    const { body } = await white.http("GET", `/api/matches/${matchId}/record`);
    expect(verifyRecordReplay(Buffer.from(body.record, "base64"))).toMatchObject({ ok: true });
    // Everyone is free again.
    await white.send("seek.create", { kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "white", stakeLux: "0" });
  }, 40_000);
});
