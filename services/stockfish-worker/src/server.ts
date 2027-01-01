import { STANDARD_FEN } from "@duskchess/game-record";
import { analyzeRequest, type AnalyzeRequest, type AnalyzeResponse } from "@duskchess/protocol/engine";
import Fastify, { type FastifyInstance } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { analyzeGame, BadGameError, checkGame, type CheckedGame } from "./analyze.ts";
import type { WorkerConfig } from "./config.ts";
import { UciEngine } from "./engine.ts";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_TTL_MS = 30_000;
/** Enough to get a line out of a working engine, and over in a few milliseconds. */
const PROBE_NODES = 100;
/** How long an idle connection stays open for the next request. */
const KEEP_ALIVE_MS = 5_000;
/** How long a stop waits for clients to hang up by themselves. An engine that has to be killed is gone after 1 s. */
const GOODBYE_MS = 2_000;

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

type Health = Readonly<{ ok: boolean; engine: string | null; error: string | null }>;

export function buildWorker(config: WorkerConfig, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 64 * 1024, keepAliveTimeout: KEEP_ALIVE_MS });
  const params = {
    threads: 1,
    hashMb: 64,
    multiPv: 3,
    nodesPerPosition: config.nodesPerPosition,
    maxPositions: config.maxPositions,
    ...config.thresholds,
  };

  // Stockfish gets one CPU, so jobs run one after another.
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  let probe: { at: number; result: Promise<Health> } | null = null;
  const stopping = new AbortController();

  if (config.token !== null) {
    const wanted = digest(`Bearer ${config.token}`);
    // Also for the health check, because each one that fails starts an engine.
    app.addHook("onRequest", async (request, reply) => {
      if (!timingSafeEqual(digest(request.headers.authorization ?? ""), wanted)) return reply.code(401).send({ error: "UNAUTHORIZED" });
    });
  }
  // An answer that is still on its way when the worker stops would leave its connection open for the next request.
  app.addHook("onSend", async (_, reply) => {
    if (stopping.signal.aborted) reply.header("connection", "close");
  });
  app.addHook("preClose", async () => {
    // Whoever asked gets an answer now, and asks the next worker again.
    stopping.abort();
    app.server.closeIdleConnections();
    // Some connections never end by themselves, such as one that hasn't asked anything yet.
    setTimeout(() => app.server.closeAllConnections(), GOODBYE_MS).unref();
  });

  /** `signal` has been running since the request arrived, so time spent in the queue counts towards the limit. */
  async function run(request: AnalyzeRequest, game: CheckedGame, signal: AbortSignal): Promise<AnalyzeResponse> {
    const started = performance.now();
    let engine: UciEngine | null = null;
    const base = () => ({
      matchId: request.matchId,
      engine: engine?.name ?? null,
      engineSha256: config.engineSha256,
      params,
      durationMs: Math.round(performance.now() - started),
    });
    try {
      // Whoever asked has given up by now, so don't even start the engine.
      signal.throwIfAborted();
      engine = await UciEngine.start(config.engine, signal);
      const running = engine;
      let sawPv = false;
      const { white, black } = await analyzeGame(
        game,
        async (...args) => {
          const lines = await running.search(...args);
          if (lines.length > 0) sawPv = true;
          return lines;
        },
        config
      );
      if (sawPv && !stopping.signal.aborted) {
        probe = { at: performance.now(), result: Promise.resolve({ ok: true, engine: running.name, error: null }) };
      }
      const each = [white.status, black.status];
      const status = each.includes("FLAGGED") ? "FLAGGED" : each.includes("INSUFFICIENT_DATA") ? "INSUFFICIENT_DATA" : "CLEAR";
      return { ...base(), status, white, black, error: null };
    } catch (error) {
      app.log.warn({ err: error, matchId: request.matchId }, "analysis failed");
      // An answer from before this failure says nothing about the engine now.
      probe = null;
      const why = stopping.signal.aborted ? "STOPPING" : signal.aborted ? "TIMEOUT" : error instanceof Error ? error.message : "unknown";
      return { ...base(), status: "FAILED", white: null, black: null, error: why };
    } finally {
      await engine?.close();
    }
  }

  /** Saying hello isn't enough: an engine can answer `uciok` and still be unable to search. */
  async function probeEngine(): Promise<Health> {
    let engine: UciEngine | null = null;
    try {
      engine = await UciEngine.start(config.engine, AbortSignal.any([stopping.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]));
      const lines = await engine.search(STANDARD_FEN, [], { nodes: PROBE_NODES, multiPv: 1 });
      if (lines.length === 0) throw new Error("engine returned no principal variation");
      return { ok: true, engine: engine.name, error: null };
    } catch (error) {
      app.log.warn({ err: error }, "the engine probe failed");
      return { ok: false, engine: null, error: error instanceof Error ? error.message : "unknown" };
    } finally {
      await engine?.close();
    }
  }

  const health = (): Promise<Health> => {
    const ttl = waiting > 0 ? Math.max(PROBE_TTL_MS, config.timeoutMs) : PROBE_TTL_MS;
    if (probe && performance.now() - probe.at <= ttl) return probe.result;
    const mine = {
      at: performance.now(),
      // Only good news is worth remembering.
      result: probeEngine().then((state) => {
        if (!state.ok && probe === mine) probe = null;
        return state;
      }),
    };
    probe = mine;
    return mine.result;
  };

  app.get("/healthz", async (_, reply) => {
    const state = await health();
    return reply.code(state.ok ? 200 : 503).send({ ...state, engineSha256: config.engineSha256, waiting });
  });

  app.post("/v1/analyze", async (request, reply) => {
    const parsed = analyzeRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "BAD_REQUEST" });
    let game: CheckedGame;
    try {
      game = checkGame(parsed.data);
    } catch (error) {
      if (error instanceof BadGameError) return reply.code(400).send({ error: "BAD_GAME", reason: error.message });
      throw error;
    }
    if (waiting >= config.maxQueue) return reply.code(503).send({ error: "BUSY" });
    waiting++;
    const disconnected = new AbortController();
    // The request body is already complete. The response closes early if the caller goes away during the search.
    const onClose = () => {
      if (!reply.raw.writableFinished) disconnected.abort();
    };
    reply.raw.once("close", onClose);
    if (reply.raw.destroyed) onClose();
    const signal = AbortSignal.any([stopping.signal, disconnected.signal, AbortSignal.timeout(config.timeoutMs)]);
    const job = last.then(() => run(parsed.data, game, signal));
    last = job.finally(() => {
      reply.raw.off("close", onClose);
      waiting--;
    });
    return job;
  });

  return app;
}
