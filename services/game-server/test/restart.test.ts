/** Crashes. The first test kills a real process. The others stop one without letting it tidy up. */
import { TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatchManager } from "../src/match-manager.ts";
import { createDb } from "../src/db.ts";
import { startServer } from "../src/server.ts";
import { recordListening, takeOver } from "../src/store.ts";
import { DATABASE_URL } from "./database-url.ts";
import { CASUAL, Client, createSchema, MATE, ORIGIN, outage, play, seat, startTestServer, TestClock, testConfig, type TestServer } from "./helpers.ts";

let schema: Awaited<ReturnType<typeof createSchema>>;
const running: (() => Promise<void>)[] = [];
beforeEach(async () => {
  schema = await createSchema();
});
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  await schema.drop();
});
const start = async (): Promise<TestServer> => {
  const server = await startTestServer(schema.schema);
  running.push(() => server.stop());
  return server;
};
const reconnect = async (client: Client, url: string): Promise<Client> => {
  const next = Object.assign(new Client(url, client.ip), { cookie: client.cookie, session: client.session });
  await next.connect();
  return next;
};
/** What a restarted server is told about how long nobody was alive. */
const downFor = (seconds: number) => schema.admin.query("UPDATE server_heartbeat SET alive_at = clock_timestamp() - $1 * interval '1 s'", [seconds]);

describe("a killed server", () => {
  /** `node src/main.ts`, as production runs it. */
  const launch = async (port = 0): Promise<{ url: string; port: number; child: ChildProcess }> => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url))], {
      env: {
        ...process.env,
        DATABASE_URL: `${DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema.schema}`)}`,
        ALLOWED_ORIGINS: ORIGIN,
        SERVER_SECRET: "test-secret-".repeat(4),
        PORT: String(port),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const url = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout!.on("data", (part) => {
        out += part;
        const found = /listening at (http:\/\/[\d.]+:\d+)/.exec(out);
        if (found) resolve(found[1]!);
      });
      child.once("exit", (code) => reject(new Error(`the server stopped (${code}): ${out}`)));
    });
    return { url, port: Number(new URL(url).port), child };
  };
  const kill = (child: ChildProcess): Promise<unknown> => {
    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    return gone;
  };

  it("loses no committed move, and the game goes on to mate in the next process", async () => {
    let server = await launch();
    let [white, black] = [await Client.open(server.url), await Client.open(server.url)];
    const { seekId } = await white.send("seek.create", { kind: "CASUAL", visibility: "PRIVATE", time: "3+0", side: "white", stakeLux: "0" });
    const matchId = (await black.send("seek.join", { seekId })).matchId!;
    await black.on("match.state");
    const moves = MATE.split(" ");
    await play(white, black, matchId, moves.slice(0, 4).join(" "));

    // Killed with a move on the wire. It may or may not have been stored, and the client can't know.
    const id = randomUUID();
    white.move(matchId, 5, moves[4]!, id).catch(() => {});
    await kill(server.child);
    await expect.poll(() => white.closed).toBe(1006);

    server = await launch(server.port);
    try {
      white = await reconnect(white, server.url);
      const waiting = (await white.on("match.state")).d;
      expect(waiting).toMatchObject({ matchId, phase: "LIVE", pausedByServer: true, clocks: { running: null } });
      expect([4, 5]).toContain(waiting.ply);
      await expect(white.move(matchId, waiting.ply + 1, "a2a3")).rejects.toThrow("SERVER_RESTARTING");
      black = await reconnect(black, server.url);
      const resumed = (await white.on("match.state", (d) => !d.pausedByServer)).d;
      expect(resumed.moves.slice(0, 4).map((m) => m.uci)).toEqual(moves.slice(0, 4));
      expect(resumed.clocks.white).toBeGreaterThan(170_000);
      // Sent again with the same ID, the move counts exactly once.
      await white.move(matchId, 5, moves[4]!, id);
      await play(white, black, matchId, moves.slice(5).join(" "), 6);
      const { end, ply } = (await black.on("match.state", (d) => d.end !== null)).d;
      expect([end!.termination, ply]).toEqual([T.CHECKMATE, 7]);
      const { body } = await white.http("GET", `/api/matches/${matchId}/record`);
      expect(verifyRecordReplay(Buffer.from(body.record, "base64"))).toMatchObject({ ok: true, gameHash: end!.gameHash });
    } finally {
      await kill(server.child);
    }
  }, 30_000);
});

describe("after a restart", () => {
  it("gives an absent Black the full first-move window once the restart wait ends", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4");
    await first.stop();
    const second = await start();
    const back = await reconnect(white, second.url);
    await back.on("match.state", (d) => d.pausedByServer);
    await second.clock.advance(60_200);
    const resumed = await back.on("match.state", (d) => !d.pausedByServer);
    expect(resumed.d).toMatchObject({ ply: 1, opponentOnline: false, clocks: { running: null } });
    expect(resumed.d.firstMoveLeftMs).toBeGreaterThan(59_000);
    await second.clock.advance(50_000);
    const from = back.mark;
    await back.send("match.state", { matchId });
    expect((await back.on("match.state", () => true, from)).d.phase).toBe("LIVE");
    await second.clock.advance(10_000);
    const { d } = await back.on("match.state", (s) => s.end !== null);
    expect(d.end).toMatchObject({ result: 4, termination: T.NO_FIRST_MOVE });
    const { body } = await back.http("GET", `/api/matches/${matchId}/record`);
    expect(verifyRecordReplay(Buffer.from(body.record, "base64"))).toMatchObject({ ok: true, record: { tailMs: 60_000 } });
  });

  it("clocks wait for both players, or 60 s, and nobody pays for the outage", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    await first.clock.advance(20_000);
    await first.stop();
    await downFor(100);

    const second = await start();
    const back = await reconnect(white, second.url);
    expect((await back.on("match.state")).d).toMatchObject({ pausedByServer: true, opponentOnline: false, clocks: { running: null } });
    await second.clock.advance(59_000);
    const from = back.mark;
    await back.send("match.state", { matchId });
    expect((await back.on("match.state", () => true, from)).d.pausedByServer).toBe(true);
    await second.clock.advance(1_200);
    // Black's 20 s of thinking before the crash are forgiven too: only the last committed move counts.
    const resumed = await back.on("match.state", (d) => !d.pausedByServer);
    expect(resumed.d.clocks.black).toBeGreaterThan(179_000);
    // Being away counts from here on.
    await second.clock.advance(44_000);
    expect(back.log.some((m) => m.t === "match.state" && m.d.end)).toBe(false);
    await second.clock.advance(1_500);
    expect((await back.on("match.state", (d) => d.end !== null)).d.end).toMatchObject({ result: 1, termination: T.ABANDONMENT });
  }, 30_000);

  it("a game is void if nobody was alive for more than 120 s", async () => {
    for (const [seconds, phase] of [[118, "LIVE"], [121, "ENDED"]] as const) {
      const first = await start();
      const { white, black, matchId } = await seat(first);
      await play(white, black, matchId, "e2e4 e7e5 g1f3");
      await first.stop();
      await downFor(seconds);
      const second = await start();
      const back = await reconnect(white, second.url);
      const from = back.mark;
      await back.send("match.state", { matchId });
      const { d } = await back.on("match.state", () => true, from);
      expect(d.phase).toBe(phase);
      if (phase === "LIVE") await schema.admin.query("UPDATE matches SET phase = 'ABORTED' WHERE id = $1", [matchId]);
      else {
        expect(d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
        const { body } = await back.http("GET", `/api/matches/${matchId}/record`);
        expect(verifyRecordReplay(Buffer.from(body.record, "base64"))).toMatchObject({ ok: true, record: { tailMs: 0 } });
        // Free to play again.
        await back.send("seek.create", { kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "white", stakeLux: "0" });
      }
      await second.stop();
      await schema.admin.query("UPDATE sessions SET active_match_id = NULL");
    }
  }, 30_000);

  it("a game that was mate before the crash gets its result", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, MATE.split(" ").slice(0, -1).join(" "));
    await first.stop();
    // The mating move was committed, and the process died before it stored the result.
    await schema.admin.query("UPDATE matches SET ply = 7 WHERE id = $1", [matchId]);
    await schema.admin.query(
      "INSERT INTO match_moves (match_id, ply, uci, san, elapsed_ms, clock_ms, client_move_id) VALUES ($1, 7, 'h5f7', 'Qxf7#', 5, 170000, gen_random_uuid())",
      [matchId]
    );
    const second = await start();
    const back = await reconnect(black, second.url);
    await back.send("match.state", { matchId });
    expect((await back.on("match.state")).d.end).toMatchObject({ result: 1, termination: T.CHECKMATE });
  });

  it("one game that can't be read doesn't keep the others from going on", async () => {
    const first = await start();
    const [bad, good] = [await seat(first), await seat(first)];
    await play(good.white, good.black, good.matchId, "e2e4 e7e5");
    await first.stop();
    await schema.admin.query("UPDATE matches SET start_fen = 'nonsense' WHERE id = $1", [bad.matchId]);
    const second = await start();
    const back = await reconnect(good.white, second.url);
    expect((await back.on("match.state")).d).toMatchObject({ matchId: good.matchId, ply: 2, phase: "LIVE" });
  });

  it("spectators stay exactly as far behind as before", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5 g1f3");
    await first.stop();
    await schema.admin.query("UPDATE match_moves SET received_at = now() - (4 - ply) * interval '12 s' WHERE match_id = $1", [matchId]);
    await schema.admin.query("UPDATE matches SET started_at = now() - interval '60 s' WHERE id = $1", [matchId]);
    const second = await start();
    const fan = await second.client();
    await fan.send("spectate.subscribe", { matchId });
    // Ply 1 is 36 s old, ply 2 is 24 s old and ply 3 is 12 s old.
    expect((await fan.on("spectate.state")).d).toMatchObject({ lastUci: "e2e4", delaySeconds: 30 });
    await second.clock.advance(7_000);
    await fan.on("spectate.state", (d) => d.lastUci === "e7e5");
    expect(fan.last("spectate.state")!.d.lastUci).toBe("e7e5");
  });

  it("a game that has just ended stays exactly as far behind, and its end is no secret for longer than before", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5");
    await black.send("match.resign", { matchId });
    await white.on("match.state", (d) => d.end !== null);
    await first.stop();
    const ago = (seconds: number) => `now() - ${seconds} * interval '1 s'`;
    await schema.admin.query(`UPDATE match_moves SET received_at = CASE ply WHEN 1 THEN ${ago(40)} ELSE ${ago(20)} END WHERE match_id = $1`, [matchId]);
    await schema.admin.query(`UPDATE matches SET started_at = ${ago(45)}, ended_at = ${ago(15)} WHERE id = $1`, [matchId]);

    const second = await start();
    const fan = await second.client();
    await fan.send("lobby.subscribe");
    // Everybody could watch it before, and as far as they can know it goes on.
    expect((await fan.on("lobby.snapshot")).d.live).toMatchObject([{ matchId }]);
    await fan.send("spectate.subscribe", { matchId });
    expect((await fan.on("spectate.state")).d).toMatchObject({ lastUci: "e2e4", end: null, delaySeconds: 30 });
    expect((await fan.http("GET", `/api/matches/${matchId}/record`)).status).toBe(409);
    await second.clock.advance(11_000);
    await fan.on("spectate.state", (d) => d.lastUci === "e7e5" && d.end === null);
    expect(fan.log.some((m) => m.t === "spectate.state" && m.d.end)).toBe(false);
    await second.clock.advance(5_000);
    expect((await fan.on("spectate.state", (d) => d.end !== null)).d.end).toMatchObject({ result: 1, termination: T.RESIGNATION });
    expect((await fan.http("GET", `/api/matches/${matchId}/record`)).status).toBe(200);
  });

  it("cancels legacy pinned tables on boot and preserves ordinary tables", async () => {
    const first = await start();
    const host = await first.client();
    const legacy = await host.send("seek.create", CASUAL);
    await first.db.query("UPDATE lobby_seeks SET pinned = true, expires_at = now() + interval '100 years' WHERE id = $1", [legacy.seekId]);
    const guest = await first.client();
    await expect(guest.send("seek.join", { seekId: legacy.seekId })).rejects.toThrow("SEEK_GONE");
    const kept = await host.send("seek.create", CASUAL);
    await first.stop();

    const second = await start();
    const { rows } = await second.db.query("SELECT status, version FROM lobby_seeks WHERE id = $1", [legacy.seekId]);
    expect(rows).toEqual([{ status: "CANCELLED", version: 2 }]);
    const visitor = await second.client();
    await visitor.send("lobby.subscribe");
    const { d } = await visitor.on("lobby.snapshot");
    expect(d.george).toEqual({ state: "away" });
    expect(d.seeks.map((s) => s.seekId)).toEqual([kept.seekId]);
    await expect(visitor.send("seek.join", { code: legacy.code })).rejects.toThrow("SEEK_GONE");
  });

  it("a result is as old as its write, and not as the statement that waited for it", async () => {
    const server = await start();
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await schema.admin.query("BEGIN");
    await schema.admin.query("SELECT 1 FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
    const sent = black.send("match.resign", { matchId });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const { rows } = await schema.admin.query("SELECT clock_timestamp() AS now");
    await schema.admin.query("COMMIT");
    await sent;
    const { rows: ended } = await schema.admin.query("SELECT ended_at FROM matches WHERE id = $1", [matchId]);
    expect(ended[0].ended_at.getTime()).toBeGreaterThanOrEqual(rows[0].now.getTime());
  });

  it("open tables close unless their owners come back within 20 s", async () => {
    const first = await start();
    const [stays, leaves] = [await first.client(), await first.client()];
    const table = { kind: "CASUAL", visibility: "PUBLIC", time: "5+0", side: "random", stakeLux: "0" };
    const kept = await stays.send("seek.create", table);
    const lost = await leaves.send("seek.create", table);
    await first.stop();
    const second = await start();
    const back = await reconnect(stays, second.url);
    await back.send("lobby.subscribe");
    expect((await back.on("lobby.snapshot")).d.seeks.map((s) => s.seekId).sort()).toEqual([kept.seekId, lost.seekId].sort());
    await second.clock.advance(20_500);
    await back.on("lobby.seek.remove", (d) => d.seekId === lost.seekId);
    expect(back.log.some((m) => m.t === "lobby.seek.remove" && m.d.seekId === kept.seekId)).toBe(false);
  });

  it("does not start recovery reconnection timers before the server is listening", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5");
    await first.stop();

    const clock = new TestClock();
    const recovering = vi.spyOn(MatchManager.prototype, "recover");
    const second = await startServer(testConfig(), { validate: true, schema: schema.schema, clock });
    running.push(() => second.stop());
    const manager = recovering.mock.contexts[0] as MatchManager;
    const row = recovering.mock.calls[0]![0];
    recovering.mockRestore();
    manager.onDbOutage();
    manager.onDbRecovered();
    manager.presence(row.white_session_id, null);
    manager.presence(row.black_session_id, null);
    await clock.advance(1);
    expect((await manager.view(row.white_session_id, matchId))?.pausedByServer).toBe(true);
    manager.presence(row.white_session_id, clock.nowNs());
    manager.presence(row.black_session_id, clock.nowNs());
    manager.onDbOutage();
    manager.onDbRecovered();
    // Longer than RESUME_WAIT_MS (60 s) + ABANDON_MS (45 s) before `listen()` opens.
    await clock.advance(110_000);
    const beforeListen = (await schema.admin.query("SELECT phase, end_phase FROM (SELECT phase, result AS end_phase FROM matches WHERE id = $1) t", [matchId])).rows[0];
    expect(beforeListen).toEqual({ phase: "LIVE", end_phase: null });

    await second.app.listen({ host: "127.0.0.1", port: 0 });
    const url = second.app.listeningOrigin;
    const back = await reconnect(white, url);
    expect((await back.on("match.state")).d).toMatchObject({ matchId, phase: "LIVE", pausedByServer: true, clocks: { running: null } });
    // Now the full 60 s reconnect window starts from listen().
    await clock.advance(59_000);
    const from = back.mark;
    await back.send("match.state", { matchId });
    expect((await back.on("match.state", () => true, from)).d.pausedByServer).toBe(true);
    await clock.advance(1_200);
    expect((await back.on("match.state", (d) => !d.pausedByServer)).d.phase).toBe("LIVE");
  }, 30_000);

  it("persists a >120 s outage decision even if an intermediate startup crashes right after takeOver", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5");
    await first.stop();
    await downFor(600);

    // Intermediate process runs takeOver() and crashes before recovering matches (even if heartbeat is touched).
    const probeDb = createDb(DATABASE_URL, { schema: schema.schema });
    try {
      await takeOver(probeDb);
    } finally {
      await probeDb.end();
    }
    await downFor(5);

    const second = await start();
    const back = await reconnect(white, second.url);
    const from = back.mark;
    await back.send("match.state", { matchId });
    const { d } = await back.on("match.state", () => true, from);
    expect(d.phase).toBe("ENDED");
    expect(d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
  }, 30_000);

  it("commits the cumulative outage decision with the listening heartbeat before a second crash", async () => {
    const first = await start();
    const { white, matchId } = await seat(first);
    await first.stop();
    await downFor(115);
    const probe = createDb(DATABASE_URL, { schema: schema.schema });
    try {
      const { epoch, downMs } = await takeOver(probe);
      expect(downMs).toBeLessThan(120_000);
      await downFor(125);
      expect(await recordListening(probe, epoch - 1n, downMs)).toBeNull();
      expect(await recordListening(probe, epoch, downMs)).toBeGreaterThan(120_000);
      const { rows } = await probe.query("SELECT phase, outage_abort FROM matches WHERE id = $1", [matchId]);
      expect(rows).toEqual([{ phase: "LIVE", outage_abort: true }]);
    } finally {
      await probe.end(); // No manager had a chance to persist the result.
    }
    const next = await start();
    const back = await reconnect(white, next.url);
    await back.send("match.state", { matchId });
    expect((await back.on("match.state")).d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
  });

  it("accumulates downtime across repeated failed startups that never reach listen()", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5");
    await first.stop();

    // Three failed startup attempts 50 s apart never call listen(); alive_at stays at the original stop time.
    const probeDb = createDb(DATABASE_URL, { schema: schema.schema });
    try {
      for (const elapsed of [50, 100, 150]) {
        await downFor(elapsed);
        await takeOver(probeDb);
      }
    } finally {
      await probeDb.end();
    }

    const second = await start();
    const back = await reconnect(white, second.url);
    const from = back.mark;
    await back.send("match.state", { matchId });
    const { d } = await back.on("match.state", () => true, from);
    expect(d.phase).toBe("ENDED");
    expect(d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
  }, 30_000);

  it("does not advance alive_at before listen() and aborts games whose cumulative startup outage exceeds 120 s", async () => {
    const first = await start();
    const { white, black, matchId } = await seat(first);
    await play(white, black, matchId, "e2e4 e7e5");
    await first.stop();
    await downFor(115);
    const before = (await schema.admin.query("SELECT alive_at FROM server_heartbeat")).rows[0].alive_at.getTime();

    const clock = new TestClock();
    const second = await startServer(testConfig(), { validate: true, schema: schema.schema, clock });
    running.push(() => second.stop());
    // 10 s spent before listen(): heartbeat loop must not touch alive_at, and 115 s + 10 s = 125 s > 120 s.
    await clock.advance(10_000);
    const stillBefore = (await schema.admin.query("SELECT alive_at FROM server_heartbeat")).rows[0].alive_at.getTime();
    expect(stillBefore).toBe(before);

    await second.app.listen({ host: "127.0.0.1", port: 0 });
    const back = await reconnect(white, second.app.listeningOrigin);
    await expect.poll(async () => (await schema.admin.query("SELECT phase FROM matches WHERE id = $1", [matchId])).rows[0].phase).toBe("ENDED");
    const from = back.mark;
    await back.send("match.state", { matchId });
    const { d } = await back.on("match.state", () => true, from);
    expect(d.phase).toBe("ENDED");
    expect(d.end).toMatchObject({ result: 4, termination: T.SERVER_ABORT });
  }, 30_000);
});

describe("two servers at once", () => {
  it("bounds the entire fenced drain even when the last pool client never returns", async () => {
    let exited = false;
    const shutdown = new AbortController();
    const old = await startTestServer(schema.schema, {}, { shutdown, onFenced: () => { exited = true; } });
    const held = await old.db.connect();
    try {
      await takeOver(old.db);
      await old.clock.advance(5_500);
      await expect.poll(() => shutdown.signal.aborted).toBe(true);
      const ending = old.stop();
      await old.clock.advance(23_000);
      expect(exited).toBe(false);
      await old.clock.advance(2_500);
      await ending;
      expect(exited).toBe(true);
    } finally {
      held.release();
      await old.stop();
      await expect.poll(() => old.db.ended).toBe(true);
    }
  });

  it("only the new one can write, and the old one hangs up as soon as it notices", async () => {
    const old = await start();
    const { white, black, matchId } = await seat(old);
    await play(white, black, matchId, "e2e4");
    const fresh = await start();
    // The old process is still running and still has both players.
    await expect(black.move(matchId, 2, "e7e5")).rejects.toThrow(/SERVER_RESTARTING/);
    await expect.poll(() => [white.closed, black.closed]).toEqual([1012, 1012]);
    const { rows } = await schema.admin.query("SELECT ply, phase FROM matches WHERE id = $1", [matchId]);
    expect(rows).toEqual([{ ply: 1, phase: "LIVE" }]);
    const [w, b] = [await reconnect(white, fresh.url), await reconnect(black, fresh.url)];
    await w.on("match.state", (d) => !d.pausedByServer);
    await play(w, b, matchId, "e7e5 g1f3", 2);
  });

  it("an idle old one notices from its heartbeat", async () => {
    const old = await start();
    const visitor = await old.client();
    await start();
    await old.clock.advance(5_100);
    await expect.poll(() => visitor.closed).toBe(1012);
    // Once fenced, the old server refuses new requests (503 while closing, then listener closed).
    const immediate = await fetch(`${old.url}/api/session`, { method: "POST", headers: { origin: ORIGIN } }).then((r) => r.status, () => 0);
    expect([0, 503]).toContain(immediate);
    await expect
      .poll(() => fetch(`${old.url}/api/session`, { method: "POST", headers: { origin: ORIGIN } }).then((r) => r.status, () => 0))
      .toBe(0);
  });
});

describe("a database that goes away in the middle of a game", () => {
  it("stops the clocks until the move is stored", async () => {
    const server = await start();
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const back = outage(server);
    const sent = white.move(matchId, 3, "g1f3");
    expect((await black.on("match.state", (d) => d.pausedByServer)).d.clocks.running).toBeNull();
    await server.clock.advance(60_000);
    expect(black.last("match.move")!.d.ply).toBe(2);
    back();
    await server.clock.advance(3_000);
    await sent;
    const { d } = await black.on("match.move", (m) => m.ply === 3);
    expect(d.clocks).toMatchObject({ black: 180_000, running: "black" });
    expect(d.clocks.white).toBeGreaterThan(179_000);
    await black.send("match.resign", { matchId });
  }, 30_000);

  it("voids the game after 120 s, once that can be stored", async () => {
    const server = await start();
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    const back = outage(server);
    white.move(matchId, 3, "g1f3").catch(() => {});
    await black.on("match.state", (d) => d.pausedByServer);
    await server.clock.advance(125_000);
    back();
    await server.clock.advance(6_000);
    expect((await black.on("match.state", (d) => d.end !== null)).d).toMatchObject({ ply: 2, end: { result: 4, termination: T.SERVER_ABORT } });
  }, 30_000);

  it("does not forfeit a reconnected player by abandonment after a database outage reopens the game", async () => {
    const server = await start();
    const { white, black, matchId } = await seat(server);
    await play(white, black, matchId, "e2e4 e7e5");
    await white.leave();
    // Advance almost to the 45 s abandonment deadline, then reconnect White just past 45 s while a DB outage prevents storing abandonment.
    await server.clock.advance(44_900);
    const db = server.db as unknown as { connect: (...args: unknown[]) => Promise<{ query: (...a: unknown[]) => Promise<unknown> }> };
    const origConnect = db.connect;
    let releaseFinish = (): void => {};
    let finishBlocked = false;
    const finishGate = new Promise<void>((resolve) => (releaseFinish = resolve));
    db.connect = (...connectArgs) => {
      if (typeof connectArgs[0] === "function") return origConnect.apply(server.db, connectArgs);
      return Promise.resolve(origConnect.apply(server.db, connectArgs)).then((client) => {
        const origTxQuery = client.query;
        client.query = async (...args) => {
          const sql = typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string })?.text ?? "");
          if (!finishBlocked && sql.includes("phase = 'ENDED'")) {
            finishBlocked = true;
            await finishGate;
            throw Object.assign(new Error("connection terminated"), { code: "57P01" });
          }
          return origTxQuery.apply(client, args);
        };
        return client;
      });
    };
    try {
      await server.clock.advance(200);
      await expect.poll(() => finishBlocked).toBe(true);
      // White reconnects at 45.1 s (dropped by the late-reconnect guard while finish is in flight).
      const reconnected = await reconnect(white, server.url);
      // The abandonment write now fails as a DB outage, pausing and then reopening the game.
      releaseFinish();
      await server.clock.advance(6_000);
      // Clocks resume; because White is already online, 50 s of normal play must NOT abandon White.
      await server.clock.advance(50_000);
      const from = reconnected.mark;
      await reconnected.send("match.state", { matchId });
      const { d } = await reconnected.on("match.state", () => true, from);
      expect(d.phase).toBe("LIVE");
      expect(d.end).toBeNull();
      await reconnected.send("match.resign", { matchId });
    } finally {
      releaseFinish();
      db.connect = origConnect;
    }
  }, 30_000);
});
