/**
 * The practice game. The lobby's small board and the full page read this one store, so a game carries on from
 * one to the other. It lives in this tab's session storage and is never sent anywhere.
 */
import { positionEnd, RESULT, STANDARD_FEN, TERMINATION } from "@duskchess/game-record";
import type { Color } from "@duskchess/protocol";
import { Chess, type PieceSymbol } from "chess.js";
import { useMemo, useRef, useSyncExternalStore } from "react";
import { colorName, describeMove, hasSaneCounters, other, squaresOfUci, title, uciOf, type BoardMove, type Promotion, type Square } from "./position";

export const PRACTICE_KEY = "duskchess.practice.v1";

/** The position after one ply. The first step of a line is its start, and has no move. */
export type Step = Readonly<{ fen: string; san: string; by: Color | null; captured: PieceSymbol | null; said: string }>;

/** A piece that slides. After Take back it runs from the square the piece left to the one it came from. */
export type Slide = Readonly<{ from: Square; to: Square; seq: number }>;

export type PracticeState = Readonly<{
  startFen: string;
  /** Every move of the line, including those after `cursor` that Redo brings back. */
  moves: readonly string[];
  /** How many of the moves are on the board. */
  cursor: number;
  orientation: Color;
  showHints: boolean;
  /** Null when nothing should slide: after a reset, a jump, a new position or a turn of the board. */
  anim: Slide | null;
  /** Derived from `startFen` and `moves`, one longer than `moves`. */
  steps: readonly Step[];
}>;

const startOf = (fen: string): Step => ({ fen, san: "", by: null, captured: null, said: "" });

/** Plays one move, or gives null if it isn't legal. */
function stepFrom(chess: Chess, uci: string): Step | null {
  try {
    const move = chess.move({ ...squaresOfUci(uci), promotion: uci[4] });
    return { fen: move.after, san: move.san, by: colorName(move.color), captured: move.captured ?? null, said: describeMove(move, chess) };
  } catch {
    return null;
  }
}

/** Every position of a line, or null if one of its moves isn't legal. */
function stepsOf(startFen: string, moves: readonly string[]): Step[] | null {
  const chess = new Chess(startFen);
  const steps = [startOf(startFen)];
  for (const uci of moves) {
    const step = stepFrom(chess, uci);
    if (!step) return null;
    steps.push(step);
  }
  return steps;
}

export type ReadFen = Readonly<{ ok: true; fen: string }> | Readonly<{ ok: false; why: string }>;

/** A FEN someone pasted. `chess.js` lets a few impossible things through, so those are caught here. */
export function readFen(typed: string): ReadFen {
  const text = typed.trim();
  if (text === "") return { ok: false, why: "Paste a position first." };
  const fields = text.split(/\s+/);
  let chess: Chess;
  try {
    chess = new Chess(fields.join(" "));
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^Invalid FEN: /, "") : "it can’t be read";
    return { ok: false, why: `This isn’t a valid FEN: ${reason}.` };
  }
  if (!hasSaneCounters(text)) return { ok: false, why: "This isn’t a valid FEN: its move counters are too high." };
  const turn = chess.turn();
  const waiting = chess.findPiece({ type: "k", color: turn === "w" ? "b" : "w" })[0];
  if (waiting && chess.isAttacked(waiting, turn)) {
    return { ok: false, why: `This position can’t happen: it is ${title(colorName(turn))}’s move, but the other king is in check.` };
  }
  const holds = (square: Square, type: PieceSymbol, color: "w" | "b"): boolean => {
    const piece = chess.get(square);
    return piece?.type === type && piece.color === color;
  };
  // Castling with a rook that isn't there, or taking a pawn that never passed, would invent a move. This comes before
  // `chess.fen()`, which tries the capture out and then leaves the missing pawn on the board.
  const file = fields[3]?.[0] ?? "-";
  const passed = file !== "-" && holds(`${file}${turn === "w" ? 5 : 4}` as Square, "p", turn === "w" ? "b" : "w");
  const rights = [
    ["K", "w", "e1", "h1"],
    ["Q", "w", "e1", "a1"],
    ["k", "b", "e8", "h8"],
    ["q", "b", "e8", "a8"],
  ] as const;
  const kept = rights.filter(([, color, king, rook]) => holds(king, "k", color) && holds(rook, "r", color)).map(([right]) => right);
  const [pieces, side, castling = "-", passant = "-", ...counters] = chess.fen().split(" ");
  return { ok: true, fen: [pieces, side, kept.filter((right) => castling.includes(right)).join("") || "-", passed ? passant : "-", ...counters].join(" ") };
}

const fresh = (): PracticeState => ({
  startFen: STANDARD_FEN,
  moves: [],
  cursor: 0,
  orientation: "white",
  showHints: true,
  anim: null,
  steps: [startOf(STANDARD_FEN)],
});

/** What an earlier page of this tab left behind. Anything that doesn't add up starts afresh. */
function saved(): PracticeState {
  try {
    const old = JSON.parse(sessionStorage.getItem(PRACTICE_KEY) ?? "null") as Partial<PracticeState> | null;
    if (!old || typeof old.startFen !== "string" || !Array.isArray(old.moves) || !old.moves.every((move) => typeof move === "string")) return fresh();
    const start = readFen(old.startFen);
    const steps = start.ok ? stepsOf(start.fen, old.moves) : null;
    if (!start.ok || !steps) return fresh();
    const cursor = Number.isInteger(old.cursor) ? Math.min(old.moves.length, Math.max(0, old.cursor!)) : old.moves.length;
    return {
      startFen: start.fen,
      moves: old.moves,
      cursor,
      orientation: old.orientation === "black" ? "black" : "white",
      showHints: old.showHints !== false,
      anim: null,
      steps,
    };
  } catch {
    return fresh();
  }
}

export class PracticeStore {
  #state = saved();
  #seq = 0;
  readonly #listeners = new Set<() => void>();

  readonly snapshot = (): PracticeState => this.#state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #set(change: Partial<PracticeState>): void {
    this.#state = { ...this.#state, ...change };
    const { startFen, moves, cursor, orientation, showHints } = this.#state;
    try {
      sessionStorage.setItem(PRACTICE_KEY, JSON.stringify({ startFen, moves, cursor, orientation, showHints }));
    } catch {
      // Storage may be full or switched off. The game still works until the page is reloaded.
    }
    for (const listener of this.#listeners) listener();
  }
  #slide = (from: Square, to: Square): Slide => ({ from, to, seq: ++this.#seq });

  /** Reads the storage again, as a reload would. */
  restore(): void {
    this.#state = saved();
    for (const listener of this.#listeners) listener();
  }

  /** Plays on from the position on the board. Moves that had been taken back are gone after that. */
  play(move: BoardMove): void {
    const { steps, moves, cursor } = this.#state;
    const uci = uciOf(move);
    const step = stepFrom(new Chess(steps[cursor]!.fen), uci);
    if (!step) return;
    this.#set({
      moves: [...moves.slice(0, cursor), uci],
      steps: [...steps.slice(0, cursor + 1), step],
      cursor: cursor + 1,
      anim: this.#slide(move.from, move.to),
    });
  }

  /** Shows the position after `ply` moves. One step slides, and a longer jump doesn't. */
  goTo(ply: number): void {
    const { moves, cursor } = this.#state;
    const next = Math.min(moves.length, Math.max(0, Math.trunc(ply)));
    if (next === cursor || Number.isNaN(next)) return;
    let anim: Slide | null = null;
    if (next === cursor + 1) {
      const { from, to } = squaresOfUci(moves[cursor]!);
      anim = this.#slide(from, to);
    } else if (next === cursor - 1) {
      const { from, to } = squaresOfUci(moves[next]!);
      anim = this.#slide(to, from);
    }
    this.#set({ cursor: next, anim });
  }
  takeBack(): void {
    this.goTo(this.#state.cursor - 1);
  }
  redo(): void {
    this.goTo(this.#state.cursor + 1);
  }

  #begin(startFen: string): void {
    this.#set({ startFen, moves: [], cursor: 0, anim: null, steps: [startOf(startFen)] });
  }
  /** Back to the position this game began from, which may be one that was loaded. */
  reset(): void {
    this.#begin(this.#state.startFen);
  }
  resetToStandard(): void {
    this.#begin(STANDARD_FEN);
  }
  loadFen(typed: string): ReadFen {
    const read = readFen(typed);
    if (read.ok) this.#begin(read.fen);
    return read;
  }
  /** Changes nothing unless the position and all of the moves are legal. */
  loadPreset(fen: string, moves: readonly string[] = []): boolean {
    const read = readFen(fen);
    const steps = read.ok ? stepsOf(read.fen, moves) : null;
    if (!read.ok || !steps) return false;
    this.#set({ startFen: read.fen, moves: [...moves], cursor: moves.length, anim: null, steps });
    return true;
  }

  flip(): void {
    this.#set({ orientation: other(this.#state.orientation), anim: null });
  }
  toggleHints(): void {
    this.#set({ showHints: !this.#state.showHints });
  }
}

export const practice = new PracticeStore();

/** The practice game, with what a `Board` needs to show it. */
export function usePractice() {
  const state = useSyncExternalStore(practice.subscribe, practice.snapshot);
  // A slide that ended before this board appeared isn't played again on it.
  const before = useRef(state.anim?.seq ?? 0);
  const last = state.moves[state.cursor - 1];
  const lastMove = useMemo(() => (last ? squaresOfUci(last) : null), [last]);
  return {
    ...state,
    step: state.steps[state.cursor]!,
    lastMove,
    animateMove: state.anim && state.anim.seq > before.current ? state.anim : null,
  };
}

export type PracticeStatus = Readonly<{ text: string; over: boolean }>;

/** Two positions are the same for a repetition when all but their counters match. */
const samePosition = (fen: string): string => fen.split(" ").slice(0, 4).join(" ");

export function statusOf({ steps, cursor }: Pick<PracticeState, "steps" | "cursor">): PracticeStatus {
  const { fen } = steps[cursor]!;
  const chess = new Chess(fen);
  const turn = colorName(chess.turn());
  const end = positionEnd(chess, 0);
  if (end?.termination === TERMINATION.CHECKMATE) {
    return { text: `Checkmate. ${title(end.result === RESULT.WhiteWin ? "white" : "black")} wins.`, over: true };
  }
  if (end?.termination === TERMINATION.STALEMATE) return { text: "Stalemate. The game is a draw.", over: true };
  if (end?.termination === TERMINATION.INSUFFICIENT_MATERIAL) return { text: "Draw. Neither side can checkmate.", over: true };
  const here = samePosition(fen);
  if (steps.slice(0, cursor + 1).filter((step) => samePosition(step.fen) === here).length >= 3) {
    return { text: "Draw by threefold repetition.", over: true };
  }
  if (end) return { text: "Draw by the 50-move rule.", over: true };
  return { text: chess.isCheck() ? `Check. ${title(turn)} to move.` : `${title(turn)} to move`, over: false };
}

const WORTH: Readonly<Record<PieceSymbol, number>> = { q: 9, r: 5, b: 3, n: 3, p: 1, k: 0 };

/** The pieces each side has taken, biggest first, and how far White is ahead on the board. */
export function materialOf({ steps, cursor }: Pick<PracticeState, "steps" | "cursor">): Readonly<{ taken: Record<Color, PieceSymbol[]>; lead: number }> {
  const taken: Record<Color, PieceSymbol[]> = { white: [], black: [] };
  for (const { by, captured } of steps.slice(1, cursor + 1)) if (by && captured) taken[by].push(captured);
  for (const pieces of Object.values(taken)) pieces.sort((a, b) => WORTH[b] - WORTH[a] || a.localeCompare(b));
  // From the board and not the captures, so promotions and loaded positions count too.
  let lead = 0;
  for (const square of new Chess(steps[cursor]!.fen).board().flat()) if (square) lead += square.color === "w" ? WORTH[square.type] : -WORTH[square.type];
  return { taken, lead };
}

/** The whole line as PGN, with the result if its last position ends the game. */
export function pgnOf({ startFen, moves, steps }: Pick<PracticeState, "startFen" | "moves" | "steps">): string {
  const chess = new Chess(startFen);
  for (const uci of moves) chess.move({ ...squaresOfUci(uci), promotion: uci[4] as Promotion | undefined });
  chess.setHeader("Event", "Dusk.Chess practice");
  chess.setHeader("Site", "Dusk.Chess");
  const { over } = statusOf({ steps, cursor: moves.length });
  chess.setHeader("Result", !over ? "*" : !chess.isCheckmate() ? "1/2-1/2" : chess.turn() === "w" ? "0-1" : "1-0");
  return chess.pgn();
}

export type Preset = Readonly<{ name: string; fen: string; moves?: readonly string[] }>;

export const OPENINGS: readonly Preset[] = [
  { name: "Standard start", fen: STANDARD_FEN },
  { name: "Italian Game", fen: STANDARD_FEN, moves: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"] },
  { name: "Sicilian Defense", fen: STANDARD_FEN, moves: ["e2e4", "c7c5"] },
  { name: "Queen’s Gambit", fen: STANDARD_FEN, moves: ["d2d4", "d7d5", "c2c4"] },
  { name: "Ruy Lopez", fen: STANDARD_FEN, moves: ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5"] },
];
export const ENDGAMES: readonly Preset[] = [
  { name: "King + Rook Endgame", fen: "8/8/8/4k3/8/8/8/R3K3 w - - 0 1" },
  { name: "Lucena Position", fen: "1K1k4/1P6/8/8/8/8/r7/2R5 w - - 0 1" },
];
