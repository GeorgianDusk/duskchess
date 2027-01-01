import { analyzeResponse } from "@duskchess/protocol/engine";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { buildWorker } from "../src/server.ts";
import { GAME } from "./games.ts";
import { worker } from "./worker.ts";

describe("POST /v1/analyze", () => {
  it("returns a report for each player", async () => {
    const { analyze } = worker("ok");
    const { code, body } = await analyze();
    expect(code).toBe(200);
    expect(analyzeResponse.parse(body)).toMatchObject({
      matchId: GAME.matchId,
      status: "CLEAR",
      engine: "Fakefish 1",
      error: null,
      white: { status: "CLEAR", acpl: 0, top1Rate: 1, engineSignal: true, timingSignal: false },
      params: { threads: 1, hashMb: 64, multiPv: 3, nodesPerPosition: 200_000, calibrated: false },
    });
  });

  it("flags engine moves played at one steady speed", async () => {
    const { analyze } = worker("ok");
    const { body } = await analyze({ ...GAME, moves: GAME.moves.map((m) => ({ ...m, elapsedMs: 3_000 })) });
    expect(body).toMatchObject({ status: "FLAGGED", white: { status: "FLAGGED" }, black: { status: "FLAGGED" } });
  });

  it.each(["hang", "silent"])("kills an engine that goes %s and reports FAILED", async (mode) => {
    const { analyze } = worker(mode, { JOB_TIMEOUT_MS: "700" });
    const started = performance.now();
    const { code, body } = await analyze();
    expect(code).toBe(200);
    expect(analyzeResponse.parse(body)).toMatchObject({ status: "FAILED", error: "TIMEOUT", white: null, black: null });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("reports FAILED when the engine crashes or can't start, and works for the next game", async () => {
    const { analyze, become } = worker("crash");
    expect((await analyze()).body).toMatchObject({ status: "FAILED", error: expect.stringMatching(/stopped/) });
    become("ok");
    expect((await analyze()).body).toMatchObject({ status: "CLEAR" });
    const missing = buildWorker(loadConfig({ STOCKFISH_BIN: "no-such-engine-here" }));
    const reply = await missing.inject({ method: "POST", url: "/v1/analyze", payload: GAME });
    expect(reply.json()).toMatchObject({ status: "FAILED", error: expect.stringMatching(/ENOENT/) });
  });

  it("refuses bad requests without starting an engine", async () => {
    const { analyze } = worker("crash");
    const [first, ...rest] = GAME.moves;
    for (const bad of [
      { ...GAME, extra: 1 },
      { ...GAME, matchId: "1" },
      { ...GAME, moves: [{ uci: "e2e4\nquit", elapsedMs: 1 }] },
      { ...GAME, moves: Array.from({ length: 601 }, () => first) },
      { ...GAME, moves: [{ ...first, elapsedMs: -1 }, ...rest] },
    ]) {
      expect(await analyze(bad)).toEqual({ code: 400, body: { error: "BAD_REQUEST" } });
    }
    expect(await analyze({ ...GAME, moves: rest })).toMatchObject({ code: 400, body: { error: "BAD_GAME" } });
    expect(await analyze({ ...GAME, startFen: "8/8/8/8/8/8/8/8 w - - 0 1\nquit" })).toMatchObject({ code: 400, body: { error: "BAD_GAME" } });
    // A legal position with a line break where a space belongs.
    const startFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR\nw KQkq - 0 1";
    expect(await analyze({ ...GAME, startFen })).toMatchObject({ code: 400, body: { error: "BAD_GAME", reason: "control characters" } });
  });

  it("queues games one at a time and turns away more than it can hold", async () => {
    const { analyze } = worker("hang", { JOB_TIMEOUT_MS: "300", MAX_QUEUE: "2" });
    const replies = await Promise.all([analyze(), analyze(), analyze()]);
    expect(replies.map((r) => r.code).sort()).toEqual([200, 200, 503]);
    expect(replies.find((r) => r.code === 503)!.body).toEqual({ error: "BUSY" });
  });

  it("counts the time in the queue towards the limit, and never starts an engine for a request that gave up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "duskchess-engine-"));
    try {
      const starts = join(dir, "starts");
      const { app, analyze } = worker("hang", { JOB_TIMEOUT_MS: "600", MAX_QUEUE: "4" }, { FAKE_STARTS: starts });
      await app.ready();
      const started = performance.now();
      const replies = await Promise.all(Array.from({ length: 4 }, () => analyze()));
      // One after another with a fresh limit each, four requests would take at least 2.4 s.
      expect(performance.now() - started).toBeLessThan(1_800);
      for (const { code, body } of replies) {
        expect(code).toBe(200);
        expect(analyzeResponse.parse(body)).toMatchObject({ status: "FAILED", error: "TIMEOUT" });
      }
      // A queued caller that gives up before its turn must never start an engine at all.
      const queuedStarts = join(dir, "queued-starts");
      const live = worker("hang", { JOB_TIMEOUT_MS: "600", MAX_QUEUE: "2" }, { FAKE_STARTS: queuedStarts });
      const caller2 = new AbortController();
      await live.app.listen({ host: "127.0.0.1", port: 0 });
      try {
        const first = fetch(`${live.app.listeningOrigin}/v1/analyze`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(GAME),
        });
        await expect.poll(async () => (await readFile(queuedStarts).catch(() => Buffer.alloc(0))).length).toBe(1);
        const second = fetch(`${live.app.listeningOrigin}/v1/analyze`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(GAME),
          signal: caller2.signal,
        }).catch((error: Error) => error.name);
        await new Promise((resolve) => setTimeout(resolve, 50));
        caller2.abort();
        expect(await second).toBe("AbortError");
        expect((await (await first).json()) as Record<string, unknown>).toMatchObject({ status: "FAILED", error: "TIMEOUT" });
        expect((await readFile(queuedStarts)).length).toBe(1);
      } finally {
        caller2.abort();
        await live.app.close();
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("reports FAILED, not INSUFFICIENT_DATA, for an engine that finds no moves", async () => {
    const { code, body } = await worker("mute").analyze();
    expect(code).toBe(200);
    expect(analyzeResponse.parse(body)).toMatchObject({ status: "FAILED", error: "engine returned no principal variation", white: null, black: null });
  });
});

describe("GET /healthz", () => {
  it("says which engine answered, or that none did", async () => {
    const good = await worker("ok").app.inject("/healthz");
    expect([good.statusCode, good.json()]).toEqual([200, { ok: true, engine: "Fakefish 1", error: null, engineSha256: null, waiting: 0 }]);
    const bad = await buildWorker(loadConfig({ STOCKFISH_BIN: "no-such-engine-here" })).inject("/healthz");
    expect([bad.statusCode, bad.json()]).toMatchObject([503, { ok: false, engine: null }]);
  });

  it.each([["mute", /no principal variation/], ["crash", /stopped/]])("isn't satisfied by a greeting: an engine that is %s fails the search", async (mode, why) => {
    const reply = await worker(mode).app.inject("/healthz");
    expect([reply.statusCode, reply.json()]).toMatchObject([503, { ok: false, engine: null, error: expect.stringMatching(why) }]);
  });

  it("forgets a good answer as soon as an analysis fails, and asks again after a bad one", async () => {
    const { app, analyze, become } = worker("ok");
    expect((await app.inject("/healthz")).statusCode).toBe(200);
    become("mute");
    // Remembered for 30 s, as long as nothing says otherwise.
    expect((await app.inject("/healthz")).statusCode).toBe(200);
    expect((await analyze()).body).toMatchObject({ status: "FAILED" });
    expect((await app.inject("/healthz")).statusCode).toBe(503);
    become("ok");
    expect((await app.inject("/healthz")).statusCode).toBe(200);
  });
});
