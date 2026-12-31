/** Chess on the page: which moves are legal, what a square holds, and how a move sounds when read aloud. */
import { STANDARD_FEN } from "@duskchess/game-record";
import type { Color } from "@duskchess/protocol";
import { Chess, type Move, type PieceSymbol, type Square } from "chess.js";

export type { PieceSymbol, Square };
export type Promotion = "q" | "r" | "b" | "n";
export type BoardMove = Readonly<{ from: Square; to: Square; promotion?: Promotion | undefined }>;

export const FILES = "abcdefgh";
export const PIECE_NAMES: Readonly<Record<PieceSymbol, string>> = {
  k: "king",
  q: "queen",
  r: "rook",
  b: "bishop",
  n: "knight",
  p: "pawn",
};

export const colorName = (color: "w" | "b"): Color => (color === "w" ? "white" : "black");
export const other = (color: Color): Color => (color === "white" ? "black" : "white");
export const title = (color: Color): string => (color === "white" ? "White" : "Black");

/** Row by row from the top of the board, as this side sees it. */
export function squaresFor(orientation: Color): Square[][] {
  const rows = Array.from({ length: 8 }, (_, y) =>
    Array.from({ length: 8 }, (_, x) =>
      orientation === "white" ? `${FILES[x]}${8 - y}` : `${FILES[7 - x]}${y + 1}`
    )
  );
  return rows as Square[][];
}

export const isLight = (square: Square): boolean => (FILES.indexOf(square[0]!) + Number(square[1])) % 2 === 0;

export const uciOf = ({ from, to, promotion }: BoardMove): string => `${from}${to}${promotion ?? ""}`;

export const squaresOfUci = (uci: string): { from: Square; to: Square } => ({
  from: uci.slice(0, 2) as Square,
  to: uci.slice(2, 4) as Square,
});

export type ReadMove = Readonly<{ ok: true; move: BoardMove }> | Readonly<{ ok: false; why: string }>;

/** A typed move: `e4`, `Nf3`, `O-O`, `e8=Q`, `e2e4` or `e7e8q`. Capitals and hyphens are forgiven. */
export function readMove(chess: Chess, typed: string): ReadMove {
  const text = typed.trim().replace(/[+#!?]+$/, "");
  if (text === "") return { ok: false, why: "Type a move, such as e4, Nf3 or e2e4." };
  const legal = chess.moves({ verbose: true });
  const done = (move: Move): ReadMove => ({
    ok: true,
    move: { from: move.from, to: move.to, promotion: move.promotion as Promotion | undefined },
  });

  const uci = /^([a-h][1-8])[-x ]?([a-h][1-8])=?([qrbn])?$/i.exec(text);
  if (uci) {
    const [from, to, promotion] = [uci[1]!.toLowerCase(), uci[2]!.toLowerCase(), uci[3]?.toLowerCase()];
    const found = legal.filter((move) => move.from === from && move.to === to);
    const move = found.find((each) => each.promotion === promotion);
    if (move) return done(move);
    if (found.length && !promotion) return { ok: false, why: `Add the new piece, such as ${from}${to}q.` };
    // "b2b4" is squares, and nothing else is written like that.
    return { ok: false, why: `${from} to ${to} isn’t a legal move here.` };
  }

  const plain = (san: string): string => san.replace(/[+#=x-]/g, "").replaceAll("0", "O");
  const wanted = plain(text);
  const exact = legal.filter((move) => plain(move.san) === wanted);
  // "nf3" means the knight, but "bc4" may be a pawn or a bishop, so exact text goes first.
  const loose = legal.filter((move) => plain(move.san).toLowerCase() === wanted.toLowerCase());
  // "Nf3" when two knights can go there. The notation has to say which.
  const vague = /^[QRBN][a-h][1-8]$/i.test(wanted)
    ? legal.filter((move) => move.piece === wanted[0]!.toLowerCase() && move.to === wanted.slice(1).toLowerCase())
    : [];
  const [only, second] = exact.length ? exact : loose.length ? loose : vague;
  if (only && !second) return done(only);
  if (second) return { ok: false, why: `${text} could mean ${only!.san} or ${second.san}. Type one of those.` };
  if (/^[a-h](?:x?[a-h])?[18]$/i.test(text)) {
    const promoting = legal.find((move) => move.promotion && plain(move.san).toLowerCase().startsWith(wanted.toLowerCase()));
    if (promoting) return { ok: false, why: `Add the new piece, such as ${promoting.san.replace(/[+#]/g, "")}.` };
  }
  return { ok: false, why: `${text} isn’t a legal move here.` };
}

/** The most a FEN may count to. Even the longest game that the rules allow is over before move 6,000. */
const MAX_COUNTER = 9_999;

/**
 * Whether the counters of a FEN, its last two fields, are ones a game could reach. `chess.js` takes any number, and writes
 * a huge one back as `1e+20`, which nothing can read again. A FEN without counters is fine.
 */
export const hasSaneCounters = (fen: string): boolean =>
  fen.trim().split(/\s+/).slice(4, 6).every((count) => Number.parseInt(count, 10) <= MAX_COUNTER);

/** "White knight to f3", for a screen reader. */
export function describeMove(move: Move, after: Chess): string {
  const side = title(colorName(move.color));
  const ending = after.isCheckmate() ? ". Checkmate." : after.isCheck() ? ". Check." : ".";
  if (move.isKingsideCastle()) return `${side} castles kingside${ending}`;
  if (move.isQueensideCastle()) return `${side} castles queenside${ending}`;
  const takes = move.captured ? ` takes ${PIECE_NAMES[move.captured]} on ${move.to}` : ` from ${move.from} to ${move.to}`;
  const how = move.isEnPassant() ? " en passant" : "";
  const becomes = move.promotion ? ` and becomes a ${PIECE_NAMES[move.promotion]}` : "";
  return `${side} ${PIECE_NAMES[move.piece]}${takes}${how}${becomes}${ending}`;
}

export type Snapshot = Readonly<{ fen: string; ply: number; last: Move | null; said: string }>;

/**
 * Follows a list of moves. A long game takes a tenth of a second to replay, so only the moves that are
 * new are played.
 */
export class Replay {
  #chess = new Chess();
  #start = STANDARD_FEN;
  #played: string[] = [];
  #snapshot: Snapshot = { fen: STANDARD_FEN, ply: 0, last: null, said: "" };

  to(startFen: string, uci: readonly string[]): Snapshot {
    const goesOn = startFen === this.#start && this.#played.length <= uci.length && this.#played.every((move, i) => move === uci[i]);
    if (goesOn && this.#played.length === uci.length) return this.#snapshot;
    if (!goesOn) {
      this.#chess = new Chess(startFen);
      this.#start = startFen;
      this.#played = [];
      this.#snapshot = { fen: this.#chess.fen(), ply: 0, last: null, said: "" };
    }
    let last = this.#snapshot.last;
    for (const next of uci.slice(this.#played.length)) {
      last = this.#chess.move({ ...squaresOfUci(next), promotion: next[4] });
      this.#played.push(next);
    }
    this.#snapshot = { fen: this.#chess.fen(), ply: this.#played.length, last, said: last ? describeMove(last, this.#chess) : "" };
    return this.#snapshot;
  }
}
