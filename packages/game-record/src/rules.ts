/** When a game is over, and who can still win on time. One copy, used by the server and by every replay check. */
import type { Chess } from "chess.js";
import { MAX_PLIES, RESULT, TERMINATION, type GameResult, type Termination } from "#record";

export type Color = "white" | "black";
export type GameEnd = Readonly<{ result: GameResult; termination: Termination }>;

export const winFor = (color: Color): GameResult => (color === "white" ? RESULT.WhiteWin : RESULT.BlackWin);

const draw = (termination: Termination): GameEnd => ({ result: RESULT.Draw, termination });

/**
 * How the position ends the game after `ply`, or null while play goes on. Checkmate comes first: `chess.js`
 * also reports a draw when mate lands on the 100th half-move.
 */
export function positionEnd(chess: Chess, ply: number): GameEnd | null {
  if (chess.isCheckmate()) {
    return { result: winFor(chess.turn() === "w" ? "black" : "white"), termination: TERMINATION.CHECKMATE };
  }
  if (chess.isStalemate()) return draw(TERMINATION.STALEMATE);
  if (chess.isInsufficientMaterial()) return draw(TERMINATION.INSUFFICIENT_MATERIAL);
  if (chess.isThreefoldRepetition()) return draw(TERMINATION.THREEFOLD);
  if (chess.isDrawByFiftyMoves()) return draw(TERMINATION.FIFTY_MOVES);
  return ply >= MAX_PLIES ? draw(TERMINATION.MOVE_CAP) : null;
}

/**
 * Whether `color` could still mate by some series of legal moves, judged on material alone.
 *
 * - Any pawn, rook or queen is enough, and so are two minor pieces that aren't same-coloured bishops.
 * - A lone knight needs an enemy piece that can stand in its own king's way without taking the knight. A pawn,
 *   knight, bishop or rook can. A queen always can take it.
 * - Bishops on one colour need an enemy pawn, knight, or bishop on the other colour. Rooks and queens can always
 *   interpose or capture.
 *
 * Fully blocked positions aren't recognised: with a pawn on the board the player on time still wins.
 */
export function canWinOnTime(chess: Chess, color: Color): boolean {
  const mine: string[] = [];
  const theirs: string[] = [];
  const bishopColours = new Set<number>();
  chess.board().forEach((row, y) =>
    row.forEach((piece, x) => {
      if (!piece || piece.type === "k") return;
      (piece.color === color[0] ? mine : theirs).push(piece.type);
      if (piece.type === "b") bishopColours.add((x + y) % 2);
    })
  );
  if (mine.length === 0) return false;
  if (mine.some((type) => type === "p" || type === "r" || type === "q")) return true;
  if (mine.every((type) => type === "b")) {
    return bishopColours.size === 2 || theirs.some((type) => type === "p" || type === "n");
  }
  return mine.length > 1 || theirs.some((type) => type !== "q");
}

/** The end of a game in which `loser` ran out of time. */
export function timeoutEnd(chess: Chess, loser: Color): GameEnd {
  const winner = loser === "white" ? "black" : "white";
  return canWinOnTime(chess, winner)
    ? { result: winFor(winner), termination: TERMINATION.TIMEOUT }
    : draw(TERMINATION.TIMEOUT_NO_MATERIAL);
}
