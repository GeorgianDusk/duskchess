/** A worker with a stand-in for Stockfish. */
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { buildWorker } from "../src/server.ts";
import { GAME } from "./games.ts";

export const FAKE = fileURLToPath(new URL("fake-engine.mjs", import.meta.url));

export function worker(mode: string, env: Record<string, string> = {}, fake: Record<string, string> = {}) {
  /** The engine sees nothing of this process's own environment. Changes count from its next start on. */
  const engineEnv: Record<string, string> = { FAKE_ENGINE: mode, FAKE_GAME: GAME.moves.map((m) => m.uci).join(" "), ...fake };
  const config = loadConfig({ STOCKFISH_BIN: process.execPath, STOCKFISH_ARGS: JSON.stringify([FAKE]), ...env });
  const app = buildWorker({ ...config, engine: { ...config.engine, env: engineEnv } });
  const analyze = async (body: unknown = GAME) => {
    const reply = await app.inject({ method: "POST", url: "/v1/analyze", payload: body as object });
    return { code: reply.statusCode, body: reply.json() };
  };
  return { app, analyze, become: (next: string) => void (engineEnv.FAKE_ENGINE = next) };
}
