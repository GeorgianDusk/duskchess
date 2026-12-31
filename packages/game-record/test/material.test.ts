import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import { canWinOnTime } from "../src/index.ts";

describe("canWinOnTime", () => {
  /** For each pair of enemy material: is there any mate at all? Tried on every placement with the mated king in one octant. */
  type Piece = "n" | "b" | "r" | "q" | "p";
  const onBoard = (x: number, y: number) => x >= 0 && x < 8 && y >= 0 && y < 8;
  const RAYS: Record<string, readonly (readonly [number, number])[]> = {
    r: [[1, 0], [-1, 0], [0, 1], [0, -1]],
    b: [[1, 1], [1, -1], [-1, 1], [-1, -1]],
    q: [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]],
    n: [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]],
  };
  const reach = (type: Piece | "k", from: number, occupied: ReadonlySet<number>): number[] => {
    const [x, y] = [from % 8, from >> 3];
    // An enemy pawn here belongs to the mated side and moves down the board.
    if (type === "p") return [[x - 1, y - 1], [x + 1, y - 1]].filter(([a, b]) => onBoard(a!, b!)).map(([a, b]) => b! * 8 + a!);
    const out: number[] = [];
    for (const [dx, dy] of RAYS[type === "k" ? "q" : type]!) {
      for (let a = x + dx, b = y + dy; onBoard(a, b); a += dx, b += dy) {
        out.push(b * 8 + a);
        if (type === "k" || type === "n" || occupied.has(b * 8 + a)) break;
      }
    }
    return out;
  };

  function mateExists(mine: Piece, theirs: Piece): boolean {
    const octant = [0, 1, 2, 3, 9, 10, 11, 18, 19, 27];
    // Pawns break the symmetry, so their king tries every square.
    const kings = theirs === "p" ? Array.from({ length: 64 }, (_, i) => i) : octant;
    for (const k of kings) {
      const nextTo = reach("k", k, new Set());
      for (let m = 0; m < 64; m++) {
        if (m === k) continue;
        for (let t = 0; t < 64; t++) {
          if (t === k || t === m || (theirs === "p" && (t < 8 || t > 55))) continue;
          if (!reach(mine, m, new Set([k, t])).includes(k)) continue;
          for (let K = 0; K < 64; K++) {
            if (K === k || K === m || K === t || nextTo.includes(K)) continue;
            const occupied = new Set([k, K, m, t]);
            if (!reach(mine, m, occupied).includes(k) || reach(theirs, t, occupied).includes(K)) continue;
            const attacked = (square: number, blockers: ReadonlySet<number>): boolean =>
              reach("k", K, blockers).includes(square) || reach(mine, m, blockers).includes(square);
            const escapes = nextTo.some((to) => to !== t && !(to === m ? reach("k", K, occupied).includes(m) : attacked(to, new Set([K, m, t]))));
            if (escapes) continue;
            const covers = reach(theirs, t, occupied);
            const [dx, dy] = [Math.sign((k % 8) - (m % 8)), Math.sign((k >> 3) - (m >> 3))];
            const between: number[] = [];
            if (mine === "b") for (let s = m + dx + dy * 8; s !== k; s += dx + dy * 8) between.push(s);
            const saves =
              theirs === "p"
                ? covers.includes(m) || between.some((s) => s === t - 8 || (s === t - 16 && t >> 3 === 6 && !occupied.has(t - 8)))
                : covers.some((s) => s === m || between.includes(s));
            if (!saves) return true;
          }
        }
      }
    }
    return false;
  }

  // White has the lone minor piece on a light square. Black's bishop stands on the other colour.
  const fen = (white: string, black: string) => new Chess(`4k3/8/${black}7/8/8/${white}7/8/4K3 w - - 0 1`);

  it.each<[Piece, Piece]>([
    ["n", "q"], ["n", "r"], ["n", "b"], ["n", "n"], ["n", "p"],
    ["b", "q"], ["b", "r"], ["b", "b"], ["b", "n"], ["b", "p"],
  ])("lone %s against %s agrees with a search of every placement", (mine, theirs) => {
    const chess = fen(mine.toUpperCase(), theirs);
    // a6 and a3 have different colours, so the b-b case here is opposite bishops.
    expect(canWinOnTime(chess, "white")).toBe(mateExists(mine, theirs));
  });
});
