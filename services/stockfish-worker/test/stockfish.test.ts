/** The real engine, natively on Linux or through WSL on Windows. It never skips: a missing engine is a failure. */
import { analyzeResponse } from "@duskchess/protocol/engine";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hashEngine, loadConfig } from "../src/config.ts";
import { UciEngine } from "../src/engine.ts";
import { buildWorker } from "../src/server.ts";
import { GAME } from "./games.ts";

const wsl = ["-d", "Ubuntu-24.04", "--"];
const ENV: Record<string, string> =
  process.platform === "win32"
    ? { STOCKFISH_BIN: "wsl", STOCKFISH_ARGS: JSON.stringify([...wsl, "/usr/games/stockfish"]) }
    : { STOCKFISH_BIN: process.env.STOCKFISH_BIN ?? "stockfish" };
/** Process IDs of every Stockfish on the machine that runs the engine. */
const running = (): string[] => {
  const command = "pgrep -x stockfish || true";
  const out = process.platform === "win32" ? execFileSync("wsl", [...wsl, "sh", "-c", command]) : execFileSync("sh", ["-c", command]);
  return out.toString().split(/\s+/).filter(Boolean);
};

describe("real Stockfish", () => {
  it("answers the health check with its name", async () => {
    const reply = await buildWorker(loadConfig(ENV)).inject("/healthz");
    expect(reply.statusCode).toBe(200);
    expect(reply.json().engine).toMatch(/^Stockfish \d+/);
  }, 20_000);

  it("finds mate in one and three ranked lines", async () => {
    const engine = await UciEngine.start(loadConfig(ENV).engine, AbortSignal.timeout(15_000));
    const mate = await engine.search("6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", [], { nodes: 20_000, multiPv: 3 });
    expect(mate).toHaveLength(3);
    expect(mate[0]).toEqual({ uci: "a1a8", cp: 99_999 });
    expect(mate[0]!.cp).toBeGreaterThan(mate[1]!.cp);
    const only = await engine.search("6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", [], { nodes: 20_000, multiPv: 3, only: "h2h3" });
    expect(only.map((line) => line.uci)).toEqual(["h2h3"]);
    await engine.close();
  }, 20_000);

  it("analyses a real 87-ply game, and gives the same answer twice", async () => {
    const analyze = async () => {
      const app = buildWorker(loadConfig({ ...ENV, NODES_PER_POSITION: "10000" }));
      return analyzeResponse.parse((await app.inject({ method: "POST", url: "/v1/analyze", payload: GAME })).json());
    };
    // Two engines at once, so a shared or timing-dependent answer would show.
    const [first, second] = await Promise.all([analyze(), analyze()]);
    expect(first).toMatchObject({ status: "CLEAR", engine: expect.stringMatching(/^Stockfish/), error: null });
    for (const report of [first.white!, first.black!]) {
      expect(report.positions).toBeGreaterThanOrEqual(15);
      expect(report.acpl).toBeGreaterThan(0);
      expect(report.acpl).toBeLessThan(150);
      expect(report.top3Rate).toBeGreaterThanOrEqual(report.top1Rate!);
      expect(report.top1Rate).toBeGreaterThan(0.2);
      expect(report.timeEntropy).toBeGreaterThan(1);
    }
    expect({ ...second, durationMs: 0 }).toEqual({ ...first, durationMs: 0 });
  }, 60_000);

  it("is killed at the time limit and leaves no process behind", async () => {
    const before = running();
    const ours = () => running().filter((pid) => !before.includes(pid));
    const app = buildWorker(loadConfig({ ...ENV, NODES_PER_POSITION: "2000000000", JOB_TIMEOUT_MS: "2500" }));
    const reply = app.inject({ method: "POST", url: "/v1/analyze", payload: GAME }).then((r) => r.json());
    await expect.poll(ours, { timeout: 2_000, interval: 100 }).toHaveLength(1);
    expect(await reply).toMatchObject({ status: "FAILED", error: "TIMEOUT" });
    await expect.poll(ours, { timeout: 8_000, interval: 300 }).toHaveLength(0);
  }, 30_000);
});

it("hashes an engine file it can read, and doesn't guess at one behind a launcher", async () => {
  expect(await hashEngine({ bin: process.execPath, args: [] })).toMatch(/^[0-9a-f]{64}$/);
  expect(await hashEngine({ bin: "wsl", args: ["--", "stockfish"] })).toBeNull();
  expect(await hashEngine({ bin: "no-such-engine-here", args: [] })).toBeNull();
});
