/** Scores one finished game. It compares moves with the engine and looks at move times. It never sees who played. */
import { clocksAfter, STANDARD_FEN, type Color } from "@duskchess/game-record";
import type { AnalyzeRequest, PlayerReport } from "@duskchess/protocol/engine";
import { Chess } from "chess.js";
import type { Thresholds } from "./config.ts";
import type { Line, SearchOptions } from "./engine.ts";

export const MIN_POSITIONS = 15;
const OPENING_PLIES = 16;
const MAX_LOSS_CP = 500;
const DECIDED_CP = 600;
const LOW_TIME_MS = 5_000;

export type Search = (startFen: string, moves: readonly string[], options: SearchOptions) => Promise<Line[]>;
export type AnalysisOptions = Readonly<{ nodesPerPosition: number; maxPositions: number; thresholds: Thresholds }>;

/** The moves aren't a legal game with these clocks. */
export class BadGameError extends Error {}

type Candidate = Readonly<{ ply: number; mover: Color; uci: string; elapsedMs: number }>;

/** A legal game. `startFen` is written by chess.js and not by whoever sent the request. */
export type CheckedGame = Readonly<{ startFen: string; moves: readonly string[]; candidates: readonly Candidate[] }>;

/** Replays a game and picks the moves worth scoring, before the engine is asked whether it was already decided. */
export function checkGame(request: AnalyzeRequest): CheckedGame {
  const startFen = request.startFen ?? STANDARD_FEN;
  // chess.js takes any white space between the fields, line breaks included.
  if (/\p{Cc}/u.test(startFen) || request.moves.some(({ uci }) => /\p{Cc}/u.test(uci))) throw new BadGameError("control characters");
  let chess: Chess;
  let clocks: ReturnType<typeof clocksAfter>;
  try {
    chess = new Chess(startFen);
    clocks = clocksAfter({ ...request, startFen, plies: request.moves });
  } catch (error) {
    throw new BadGameError(error instanceof Error ? error.message : "unreadable game");
  }
  const checked = { startFen: chess.fen(), moves: request.moves.map(({ uci }) => uci) };
  const candidates: Candidate[] = [];
  let capturedOn: string | null = null;
  request.moves.forEach(({ uci, elapsedMs }, i) => {
    const ply = i + 1;
    const mover: Color = chess.turn() === "w" ? "white" : "black";
    const choices = ply > OPENING_PLIES ? chess.moves().length : 0;
    let move: ReturnType<Chess["move"]>;
    try {
      move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      throw new BadGameError(`ply ${ply} is illegal`);
    }
    if (move.lan !== uci) throw new BadGameError(`ply ${ply} is illegal`);
    const recapture = move.isCapture() && move.to === capturedOn;
    capturedOn = move.isCapture() ? move.to : null;
    if (choices > 2 && !recapture && clocks[i]![mover] >= LOW_TIME_MS) candidates.push({ ply, mover, uci, elapsedMs });
  });
  return { ...checked, candidates };
}

/** At most `max` items, spread evenly, so a long game isn't judged by its first moves alone. */
export function spread<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  return Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]!);
}

/**
 * Entropy of move times in bits, over 0, 1, 2–3, 4–7, 8–15, 16–31, 32–63 and 64 or more seconds. Times are
 * rounded to whole seconds because the games used for calibration have no finer clock.
 */
export function timeEntropy(times: readonly number[]): number {
  const buckets = new Array<number>(8).fill(0);
  for (const ms of times) {
    const s = Math.round(ms / 1000);
    buckets[s === 0 ? 0 : Math.min(7, Math.floor(Math.log2(s)) + 1)]!++;
  }
  return buckets.reduce((sum, n) => (n ? sum - (n / times.length) * Math.log2(n / times.length) : sum), 0);
}

const mean = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
const round = (value: number): number => Math.round(value * 1e4) / 1e4;

/**
 * The best line of a search. Every position that is scored has legal moves, so an engine that answers with none is
 * broken. Skipping the position would make that look like a game too short to judge.
 */
function bestOf(lines: readonly Line[]): Line {
  const best = lines[0];
  if (!best) throw new Error("engine returned no principal variation");
  return best;
}

export async function analyzeGame(game: CheckedGame, search: Search, options: AnalysisOptions): Promise<Record<Color, PlayerReport>> {
  const { startFen, moves, candidates } = game;
  const { thresholds } = options;

  const report = async (color: Color): Promise<PlayerReport> => {
    const mine = candidates.filter((c) => c.mover === color);
    const losses: number[] = [];
    const scoredTimes: number[] = [];
    let top1 = 0;
    let top3 = 0;
    // Match one MultiPV line's share of the node budget so single-move follow-ups don't double total CPU cost.
    const playedNodes = Math.max(1, Math.ceil(options.nodesPerPosition / 3));
    // The budget covers every position searched, so one that turns out to be decided still uses it up.
    for (const { ply, uci, elapsedMs } of spread(mine, options.maxPositions)) {
      const before = moves.slice(0, ply - 1);
      const lines = await search(startFen, before, { nodes: options.nodesPerPosition, multiPv: 3 });
      const best = bestOf(lines);
      if (Math.abs(best.cp) > DECIDED_CP) continue;
      const rank = lines.findIndex((line) => line.uci === uci);
      if (rank === 0) top1++;
      if (rank >= 0) top3++;
      const played = lines[rank] ?? bestOf(await search(startFen, before, { nodes: playedNodes, multiPv: 3, only: uci }));
      losses.push(Math.min(MAX_LOSS_CP, Math.max(0, best.cp - played.cp)));
      scoredTimes.push(elapsedMs);
    }

    const counts = { positions: losses.length, timedMoves: scoredTimes.length };
    if (losses.length < MIN_POSITIONS) {
      const none = { acpl: null, top1Rate: null, top3Rate: null, timeEntropy: null, engineSignal: false, timingSignal: false };
      return { status: "INSUFFICIENT_DATA", ...counts, ...none };
    }
    const acpl = mean(losses);
    const top1Rate = top1 / losses.length;
    const top3Rate = top3 / losses.length;
    const entropy = timeEntropy(scoredTimes);
    const engineSignal = acpl <= thresholds.maxAcpl && top1Rate >= thresholds.minTop1 && top3Rate >= thresholds.minTop3;
    const timingSignal = entropy <= thresholds.maxTimeEntropy;
    return {
      // Strong play alone never flags anyone, and neither does a steady rhythm.
      status: engineSignal && timingSignal ? "FLAGGED" : "CLEAR",
      ...counts,
      acpl: round(acpl),
      top1Rate: round(top1Rate),
      top3Rate: round(top3Rate),
      timeEntropy: round(entropy),
      engineSignal,
      timingSignal,
    };
  };

  return { white: await report("white"), black: await report("black") };
}
