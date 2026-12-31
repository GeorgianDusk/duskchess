import { encodeRecord, RESULT, STANDARD_FEN, TERMINATION, ZERO_32, type GameRecord } from "../src/index.ts";

export const moves = (text: string, elapsedMs = 1_000): { uci: string; elapsedMs: number }[] =>
  text.split(/\s+/).filter(Boolean).map((uci) => ({ uci, elapsedMs }));

/** The §4.3 game: Scholar's mate at 3+0. */
export const GOLDEN: GameRecord = {
  chainId: 2,
  contractId: "ce".repeat(32),
  matchId: "11".repeat(32),
  serverMatchId: "00112233-4455-6677-8899-aabbccddeeff",
  variant: 0,
  startFen: STANDARD_FEN,
  baseMs: 180_000,
  incrementMs: 0,
  startedAtMs: 1_798_761_600_000,
  result: RESULT.WhiteWin,
  termination: TERMINATION.CHECKMATE,
  tailMs: 0,
  plies: [
    { uci: "e2e4", elapsedMs: 1200 },
    { uci: "e7e5", elapsedMs: 900 },
    { uci: "d1h5", elapsedMs: 2100 },
    { uci: "b8c6", elapsedMs: 1500 },
    { uci: "f1c4", elapsedMs: 1800 },
    { uci: "g8f6", elapsedMs: 2400 },
    { uci: "h5f7", elapsedMs: 3000 },
  ],
};
export const GOLDEN_CASUAL: GameRecord = { ...GOLDEN, chainId: 0, contractId: ZERO_32, matchId: ZERO_32 };
/** Fixed wire vector shared with Rust. Its original tail is independent of the current clock rules. */
export const GOLDEN_NO_MOVE: GameRecord = {
  ...GOLDEN,
  result: RESULT.Void,
  termination: TERMINATION.NO_FIRST_MOVE,
  tailMs: 20_000,
  plies: [],
};
export const NO_MOVE: GameRecord = { ...GOLDEN_NO_MOVE, tailMs: 60_000 };

/** Every termination with the results it allows. */
export const PAIRS: readonly (readonly [termination: number, results: readonly number[]])[] = [
  [1, [1, 2]], [2, [1, 2]], [3, [1, 2]], [4, [1, 2]],
  [5, [3]], [6, [3]], [7, [3]], [8, [3]], [9, [3]], [10, [3]], [11, [3]],
  [12, [4]], [13, [4]],
];

export const casual = (change: Partial<GameRecord>): Uint8Array => encodeRecord({ ...GOLDEN_CASUAL, ...change });
