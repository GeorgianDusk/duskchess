import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

/**
 * When a player is flagged. These are starting values: nobody has run them against real games yet (§2.4,
 * "Calibration"), so every report carries `calibrated: false` until someone sets THRESHOLDS_CALIBRATED.
 */
export type Thresholds = Readonly<{ maxAcpl: number; minTop1: number; minTop3: number; maxTimeEntropy: number; calibrated: boolean }>;

/** `env` is what the engine gets on top of the little that starting a program takes. */
export type EngineCommand = Readonly<{ bin: string; args: readonly string[]; env?: Readonly<Record<string, string>> }>;

export type WorkerConfig = Readonly<{
  host: string;
  port: number;
  /** Null lets everyone in who can connect. */
  token: string | null;
  engine: EngineCommand;
  engineSha256: string | null;
  nodesPerPosition: number;
  maxPositions: number;
  timeoutMs: number;
  maxQueue: number;
  thresholds: Thresholds;
}>;

const jsonArgs = z
  .string()
  .default("[]")
  .transform((text, ctx) => {
    try {
      return z.array(z.string()).parse(JSON.parse(text));
    } catch {
      ctx.addIssue('must be a JSON array of strings, such as ["-d","Ubuntu-24.04","--","stockfish"]');
      return z.NEVER;
    }
  });
const int = (fallback: number, min = 1) => z.coerce.number().int().min(min).default(fallback);
const rate = (fallback: number) => z.coerce.number().min(0).max(1).default(fallback);

const env = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: int(8082, 0),
  /** Callers must send it as a bearer token. Needed unless only this computer or our own private network can connect. */
  ENGINE_TOKEN: z.string().min(16).optional(),
  STOCKFISH_BIN: z.string().min(1).default("stockfish"),
  STOCKFISH_ARGS: jsonArgs,
  STOCKFISH_SHA256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  NODES_PER_POSITION: int(200_000),
  MAX_POSITIONS_PER_PLAYER: int(40).pipe(z.number().max(300)),
  JOB_TIMEOUT_MS: int(90_000),
  MAX_QUEUE: int(16),
  FLAG_MAX_ACPL: z.coerce.number().min(0).default(12),
  FLAG_MIN_TOP1: rate(0.8),
  FLAG_MIN_TOP3: rate(0.95),
  FLAG_MAX_TIME_ENTROPY: z.coerce.number().min(0).max(3).default(1),
  THRESHOLDS_CALIBRATED: z.enum(["true", "false"]).default("false"),
});

/** This computer, or Fly.io's private network, where only our own apps are. */
const isPrivateHost = (host: string): boolean => /^(?:localhost|127(?:\.\d{1,3}){3}|::1|fly-local-6pn)$/.test(host);

export function loadConfig(source: NodeJS.ProcessEnv = process.env): WorkerConfig {
  // An empty line in an environment file means "not set".
  const e = env.parse({ ...source, ENGINE_TOKEN: source.ENGINE_TOKEN || undefined });
  if (!e.ENGINE_TOKEN && !isPrivateHost(e.HOST)) throw new Error(`others can reach HOST=${e.HOST}, so ENGINE_TOKEN has to be set`);
  return {
    host: e.HOST,
    port: e.PORT,
    token: e.ENGINE_TOKEN ?? null,
    engine: { bin: e.STOCKFISH_BIN, args: e.STOCKFISH_ARGS },
    engineSha256: e.STOCKFISH_SHA256 ?? null,
    nodesPerPosition: e.NODES_PER_POSITION,
    maxPositions: e.MAX_POSITIONS_PER_PLAYER,
    timeoutMs: e.JOB_TIMEOUT_MS,
    maxQueue: e.MAX_QUEUE,
    thresholds: {
      maxAcpl: e.FLAG_MAX_ACPL,
      minTop1: e.FLAG_MIN_TOP1,
      minTop3: e.FLAG_MIN_TOP3,
      maxTimeEntropy: e.FLAG_MAX_TIME_ENTROPY,
      calibrated: e.THRESHOLDS_CALIBRATED === "true",
    },
  };
}

/** SHA-256 of the engine file, or null when a launcher such as `wsl` starts it and the file isn't ours to read. */
export async function hashEngine({ bin, args }: EngineCommand): Promise<string | null> {
  if (args.length > 0) return null;
  const candidates = isAbsolute(bin) ? [bin] : (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, bin));
  const file = candidates.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!file) return null;
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}
