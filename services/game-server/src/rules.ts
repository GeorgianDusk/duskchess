/**
 * One game of chess with its clocks, and nothing about sockets, timers or the database. Callers pass in how
 * much time a move took. The rules themselves live in `@duskchess/game-record`, where the browser checks them too.
 */
import {
  chargeMove,
  encodeRecord,
  FIRST_MOVE_MS,
  hashRecordHex,
  isCharged,
  positionEnd,
  RESULT,
  STANDARD_FEN,
  TERMINATION,
  timeoutEnd,
  winFor,
  ZERO_32,
  type Color,
  type GameEnd,
  type RecordPly,
} from "@duskchess/game-record";
import { Chess, type Move } from "chess.js";

export { FIRST_MOVE_MS, STANDARD_FEN, winFor, type Color, type GameEnd };

export const MAX_DRAW_OFFERS = 3;
export const ABANDON_MS = 45_000;
/** After a restart, clocks wait this long for both players. */
export const RESUME_WAIT_MS = 60_000;
/** A longer outage voids the game. */
export const MAX_OUTAGE_MS = 120_000;

export const opponentOf = (color: Color): Color => (color === "white" ? "black" : "white");


export type GameMove = RecordPly & Readonly<{ san: string }>;
/** A legal move, worked out but not played yet. Nobody may see it before it is committed. */
export type PreparedMove = GameMove &
  Readonly<{ ply: number; mover: Color; clockMs: number; clocks: Readonly<Record<Color, number>>; end: GameEnd | null; fen: string }>;

export type GameSetup = Readonly<{
  startFen: string;
  baseMs: number;
  incrementMs: number;
  startedAtMs: number;
  serverMatchId: string;
  /** Both only for a staked game. */
  contractId?: string | null;
  escrowMatchId?: string | null;
}>;

export class Game {
  readonly setup: GameSetup;
  readonly #chess: Chess;
  readonly #moves: GameMove[] = [];
  #clocks: Record<Color, number>;
  /** How the position on the board ends the game, or null. Kept, because working it out is the slow part. */
  #end: GameEnd | null;

  /** `played` are moves this server accepted before. They are checked for legality, but not for an earlier ending. */
  constructor(setup: GameSetup, played: readonly RecordPly[] = []) {
    this.setup = setup;
    this.#chess = new Chess(setup.startFen);
    this.#clocks = { white: setup.baseMs, black: setup.baseMs };
    for (const { uci, elapsedMs } of played) {
      const ply = this.ply + 1;
      const mover = this.turn;
      const clockMs = chargeMove(ply, this.#clocks[mover], elapsedMs, setup.incrementMs);
      const move = clockMs === null ? null : this.#step(uci);
      if (!move) throw new Error(`stored ply ${ply} isn't a legal move with these clocks`);
      this.#clocks[mover] = clockMs!;
      this.#moves.push({ uci, san: move.san, elapsedMs });
    }
    this.#end = positionEnd(this.#chess, this.ply);
  }

  get ply(): number {
    return this.#moves.length;
  }
  get turn(): Color {
    return this.#chess.turn() === "w" ? "white" : "black";
  }
  get fen(): string {
    return this.#chess.fen();
  }
  get moves(): readonly GameMove[] {
    return this.#moves;
  }
  get clocks(): Readonly<Record<Color, number>> {
    return this.#clocks;
  }
  /** Whether the player to move is using up their own clock. Plies 1 and 2 are free. */
  get charged(): boolean {
    return isCharged(this.ply + 1);
  }
  /** How long the player to move may take. */
  get limitMs(): number {
    return this.charged ? this.#clocks[this.turn] : FIRST_MOVE_MS;
  }
  get end(): GameEnd | null {
    return this.#end;
  }

  /** Works out a move without playing it. Null if it is illegal or there wasn't time for it. */
  prepare(uci: string, elapsedMs: number): PreparedMove | null {
    const ply = this.ply + 1;
    const mover = this.turn;
    const clockMs = chargeMove(ply, this.#clocks[mover], elapsedMs, this.setup.incrementMs);
    if (clockMs === null || this.#end) return null;
    const move = this.#step(uci);
    if (!move) return null;
    const end = positionEnd(this.#chess, ply);
    this.#chess.undo();
    return { ply, mover, uci, san: move.san, elapsedMs, clockMs, clocks: { ...this.#clocks, [mover]: clockMs }, end, fen: move.after };
  }

  play({ ply, uci, san, elapsedMs, clocks, end }: PreparedMove): void {
    if (ply !== this.ply + 1) throw new Error("moves must be played in order");
    this.#step(uci);
    this.#clocks = { ...clocks };
    this.#end = end;
    this.#moves.push({ uci, san, elapsedMs });
  }

  /** Moves the pieces and nothing else. Null, with the board as it was, if the move is illegal. */
  #step(uci: string): Move | null {
    try {
      const move = this.#chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      if (move.lan === uci) return move;
      // `chess.js` ignores a promotion letter on a move that doesn't promote.
      this.#chess.undo();
    } catch {
      // `chess.js` throws for an illegal move.
    }
    return null;
  }

  /** The end of the game when the player to move has used all their time. */
  timeUp(): GameEnd {
    return this.charged ? timeoutEnd(this.#chess, this.turn) : { result: RESULT.Void, termination: TERMINATION.NO_FIRST_MOVE };
  }

  /** The canonical record and its hash. `tailMs` is what the player to move used after the last ply. */
  finish(end: GameEnd, tailMs: number): { record: Uint8Array; gameHash: string } {
    const { contractId, escrowMatchId, ...setup } = this.setup;
    const staked = contractId != null && escrowMatchId != null;
    const record = encodeRecord({
      ...setup,
      chainId: staked ? 2 : 0,
      contractId: staked ? contractId : ZERO_32,
      matchId: staked ? escrowMatchId : ZERO_32,
      variant: 0,
      ...end,
      tailMs: Math.min(tailMs, this.limitMs),
      plies: this.#moves.map(({ uci, elapsedMs }) => ({ uci, elapsedMs })),
    });
    return { record, gameHash: hashRecordHex(record) };
  }
}
