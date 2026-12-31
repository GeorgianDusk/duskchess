/** Between the game server and the engine worker. The browser never needs this, so it has its own entry point. */
import { z } from "zod";
import { ms, uuid } from "#common";

export const analyzeRequest = z.strictObject({
  matchId: uuid,
  moves: z
    .array(z.strictObject({ uci: z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/), elapsedMs: ms }))
    .max(600),
  baseMs: z.int().positive().max(0xffff_ffff),
  incrementMs: z.int().nonnegative().max(0xffff_ffff),
  startFen: z.string().max(255).optional(),
});
export type AnalyzeRequest = z.infer<typeof analyzeRequest>;

export const playerReport = z.strictObject({
  status: z.enum(["CLEAR", "INSUFFICIENT_DATA", "FLAGGED"]),
  /** Positions that count towards the engine signal. */
  positions: z.int().nonnegative(),
  /** Average centipawn loss, each move capped at 500. */
  acpl: z.number().nullable(),
  top1Rate: z.number().nullable(),
  top3Rate: z.number().nullable(),
  /** Moves that count towards the timing signal. */
  timedMoves: z.int().nonnegative(),
  /** Shannon entropy in bits over eight log-spaced buckets, so 0 to 3. */
  timeEntropy: z.number().nullable(),
  engineSignal: z.boolean(),
  timingSignal: z.boolean(),
});
export type PlayerReport = z.infer<typeof playerReport>;

export const analyzeResponse = z.strictObject({
  matchId: uuid,
  status: z.enum(["CLEAR", "INSUFFICIENT_DATA", "FLAGGED", "FAILED"]),
  engine: z.string().nullable(),
  engineSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  params: z.record(z.string(), z.union([z.number(), z.boolean()])),
  white: playerReport.nullable(),
  black: playerReport.nullable(),
  durationMs: ms,
  /** Only with `FAILED`. */
  error: z.string().nullable(),
});
export type AnalyzeResponse = z.infer<typeof analyzeResponse>;
