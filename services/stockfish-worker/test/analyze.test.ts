import type { AnalyzeRequest } from "@duskchess/protocol/engine";
import { describe, expect, it } from "vitest";
import { analyzeGame, BadGameError, checkGame, spread, timeEntropy, type AnalysisOptions, type Search } from "../src/analyze.ts";
import { loadConfig, type Thresholds } from "../src/config.ts";
import { collectInfoLines, parseInfo, selectLines, type Line } from "../src/engine.ts";
import { GAME, toUci } from "./games.ts";

const thresholds: Thresholds = loadConfig({}).thresholds;
const options = { nodesPerPosition: 1_000, maxPositions: 40, thresholds };
const candidates = (game: AnalyzeRequest) => checkGame(game).candidates;
const analyze = (game: AnalyzeRequest, search: Search, o: AnalysisOptions) => analyzeGame(checkGame(game), search, o);

/** An engine whose first choice is the move that was played, or some other move. */
const engine = (agree: boolean, change: (line: Line, ply: number) => Line = (line) => line) => {
  const asked: { ply: number; only: string | undefined; nodes: number }[] = [];
  const search: Search = async (_, moves, { only, nodes }) => {
    const ply = moves.length + 1;
    asked.push({ ply, only, nodes });
    const played = GAME.moves[moves.length]!.uci;
    if (only) return [change({ uci: only, cp: -60 }, ply)];
    return [agree ? played : "a1a1", "b1b1", "c1c1"].map((uci, i) => change({ uci, cp: 40 - i * 10 }, ply));
  };
  return { search, asked };
};
const steady = (game: AnalyzeRequest, elapsedMs: number): AnalyzeRequest => ({
  ...game,
  moves: game.moves.map((m) => ({ ...m, elapsedMs })),
});

describe("which positions count", () => {
  const plies = (game: AnalyzeRequest) => candidates(game).map((c) => c.ply);

  it("skips the first 16 plies", () => {
    expect(Math.min(...plies(GAME))).toBeGreaterThan(16);
  });

  it("skips a recapture on the same square, but not another capture", () => {
    // 9. Qxh6 takes back on h6. 14... exd4 is a capture and 15. Rxd4 takes back.
    const counted = plies(GAME);
    expect(counted).toContain(28);
    expect(counted).not.toContain(29);
    expect(counted).not.toContain(17);
  });

  it("skips positions with two legal moves or fewer", () => {
    // 25. Re7+ leaves Black three moves at most, and 27. b4+ leaves the king one or two.
    expect(plies(GAME)).not.toContain(54);
  });

  it("skips moves made with under 5 s left, and keeps one made with exactly 5 s", () => {
    // White has made 9 moves before ply 19, of which the first isn't charged.
    const at = (left: number): AnalyzeRequest => {
      const game = steady(GAME, 0);
      const moves = game.moves.map((m, i) => (i === 2 ? { ...m, elapsedMs: GAME.baseMs - left } : m));
      return { ...game, moves };
    };
    expect(plies(at(5_000))).toContain(19);
    expect(plies(at(4_999))).not.toContain(19);
    expect(plies(at(4_999))).toContain(20);
  });

  it("refuses games that can't have happened", () => {
    const change = (moves: AnalyzeRequest["moves"]) => () => candidates({ ...GAME, moves });
    expect(change([{ uci: "e2e5", elapsedMs: 0 }])).toThrow(BadGameError);
    expect(change([{ uci: "e2e4q", elapsedMs: 0 }])).toThrow(BadGameError);
    expect(change(GAME.moves.map((m) => ({ ...m, elapsedMs: 19_000 })))).toThrow(BadGameError);
    expect(() => candidates({ ...GAME, startFen: "not a position" })).toThrow(BadGameError);
  });

  it("refuses a control character anywhere, also where chess.js would take it for a space", () => {
    const fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    for (const bad of ["\n", "\r\n", "\t", "\0", "\u0085"]) {
      expect(() => checkGame({ ...GAME, startFen: fen.replace(" ", bad) })).toThrow(BadGameError);
      expect(() => checkGame({ ...GAME, startFen: `${fen}${bad}` })).toThrow(BadGameError);
      expect(() => checkGame({ ...GAME, moves: [{ uci: `e2e4${bad}`, elapsedMs: 0 }] })).toThrow(BadGameError);
    }
  });

  it("gives the engine a start position that chess.js wrote", async () => {
    // An en passant square that no pawn can use, and more spaces than the format has.
    const startFen = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR  b KQkq e3  0 1";
    expect(checkGame({ ...GAME, startFen, moves: [] }).startFen).toBe("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1");
    const fens = new Set<string>();
    const { search } = engine(true);
    await analyzeGame({ ...checkGame(GAME), startFen: "as checked" }, (fen, ...rest) => (fens.add(fen), search(fen, ...rest)), options);
    expect([...fens]).toEqual(["as checked"]);
  });

  it("samples a long game evenly and never repeats a position", () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    const picked = spread(items, 40);
    expect(new Set(picked).size).toBe(40);
    expect(picked[0]).toBe(0);
    expect(picked.at(-1)).toBeGreaterThan(240);
    expect(spread(items.slice(0, 40), 40)).toEqual(items.slice(0, 40));
  });
});

describe("signals", () => {
  it("measures entropy over eight log-spaced buckets", () => {
    expect(timeEntropy([3_000, 3_000, 2_600])).toBe(0);
    expect(timeEntropy([0, 1_000])).toBe(1);
    expect(timeEntropy([0, 1, 2, 4, 8, 16, 32, 64].map((s) => s * 1_000))).toBe(3);
    // 1.4 s and 0.6 s both round to 1 s.
    expect(timeEntropy([1_400, 600])).toBe(0);
    expect(timeEntropy([64_000, 500_000])).toBe(0);
  });

  it("flags only when the engine match and the steady rhythm come together", async () => {
    const cases = [
      [true, steady(GAME, 3_000), "FLAGGED"],
      [true, GAME, "CLEAR"],
      [false, steady(GAME, 3_000), "CLEAR"],
      [false, GAME, "CLEAR"],
    ] as const;
    for (const [agree, game, status] of cases) {
      const { white, black } = await analyze(game, engine(agree).search, options);
      expect([white.status, black.status]).toEqual([status, status]);
      expect(white).toMatchObject({ engineSignal: agree, timingSignal: game !== GAME });
    }
  });

  it("scores a move outside the top three with a symmetric single-move search budget", async () => {
    const { search, asked } = engine(false);
    const { white } = await analyze(GAME, search, options);
    expect(white).toMatchObject({ acpl: 100, top1Rate: 0, top3Rate: 0 });
    expect(asked.filter((a) => a.only).every((a) => a.only === GAME.moves[a.ply - 1]!.uci && a.nodes === 334)).toBe(true);
  });

  it("computes timing entropy only from scored non-decided positions", async () => {
    // Steady 3 s timing while the game is still undecided, then wildly varied times after ±600 cp.
    const padded: AnalyzeRequest = {
      ...GAME,
      moves: GAME.moves.map((m, i) => ({
        ...m,
        elapsedMs: i + 1 >= 60 ? [0, 1_000, 3_000, 7_000, 15_000, 35_000][i % 6]! : 3_000,
      })),
    };
    const decidedLate = engine(true, (line, ply) => (ply >= 60 ? { ...line, cp: 800 } : line)).search;
    const { white, black } = await analyze(padded, decidedLate, options);
    expect([white.status, black.status]).toEqual(["FLAGGED", "FLAGGED"]);
    expect(white.timeEntropy).toBe(0);
    expect(white.timedMoves).toBe(white.positions);
  });

  it("caps one blunder at 500 and never counts a gain", async () => {
    const lost = await analyze(GAME, engine(false, (l) => (l.uci.length && l.cp === -60 ? { ...l, cp: -99_990 } : l)).search, options);
    expect(lost.white.acpl).toBe(500);
    const better = await analyze(GAME, engine(false, (l) => (l.cp === -60 ? { ...l, cp: 90 } : l)).search, options);
    expect(better.white.acpl).toBe(0);
  });

  it("skips positions beyond ±600 cp, mates included, and needs 15 of them", async () => {
    const decidedFrom = (ply: number, cp: number) => engine(true, (line, at) => (at >= ply ? { ...line, cp } : line)).search;
    for (const cp of [601, -601, 99_999, -99_999]) {
      const { white, black } = await analyze(steady(GAME, 3_000), decidedFrom(30, cp), options);
      expect([white.status, black.status]).toEqual(["INSUFFICIENT_DATA", "INSUFFICIENT_DATA"]);
      expect(white).toMatchObject({ acpl: null, engineSignal: false });
    }
    const edge = await analyze(steady(GAME, 3_000), decidedFrom(30, 600), options);
    expect(edge.white.status).toBe("FLAGGED");
  });

  it("searches at most the budgeted number of positions per player", async () => {
    const { search, asked } = engine(true);
    const { white, black } = await analyze(GAME, search, { ...options, maxPositions: 15 });
    expect(asked).toHaveLength(30);
    expect([white.positions, black.positions]).toEqual([15, 15]);
  });

  it("fails on an engine without a line for a position, and doesn't call that too little data", async () => {
    const silent: Search = async () => [];
    await expect(analyze(GAME, silent, options)).rejects.toThrow("engine returned no principal variation");
    // Also when only one search out of many comes back empty, whether it was for the best move or for the played one.
    const { search } = engine(false);
    const gap = (when: (ply: number, only?: string) => boolean): Search => async (fen, moves, o) => (when(moves.length + 1, o.only) ? [] : search(fen, moves, o));
    const last = candidates(GAME).at(-1)!.ply;
    await expect(analyze(GAME, gap((ply, only) => ply === last && !only), options)).rejects.toThrow(/no principal variation/);
    await expect(analyze(GAME, gap((ply, only) => ply === last && only !== undefined), options)).rejects.toThrow(/no principal variation/);
  });

  it("has nothing to say about a short game", async () => {
    const short = { ...GAME, moves: toUci("f3 e5 g4 Qh4#").map((uci) => ({ uci, elapsedMs: 1_000 })) };
    const { search, asked } = engine(true);
    const { white } = await analyze(short, search, options);
    expect(white).toMatchObject({ status: "INSUFFICIENT_DATA", positions: 0 });
    expect(asked).toHaveLength(0);
  });
});

it("reads real info lines and nothing else", () => {
  expect(parseInfo("info depth 15 seldepth 22 multipv 2 score cp -31 nodes 200123 nps 1 hashfull 5 tbhits 0 time 9 pv e7e5 g1f3")).toEqual({ depth: 15, rank: 2, cp: -31, uci: "e7e5" });
  expect(parseInfo("info depth 5 seldepth 5 multipv 1 score mate 3 nodes 9 pv a7a8q b8c7")).toEqual({ depth: 5, rank: 1, cp: 99_997, uci: "a7a8q" });
  expect(parseInfo("info depth 5 seldepth 5 multipv 1 score mate -2 nodes 9 pv h7h6")).toMatchObject({ depth: 5, cp: -99_998 });
  expect(parseInfo("info depth 9 multipv 1 score cp 12 upperbound nodes 9 pv e2e4")).toBeNull();
  expect(parseInfo("info depth 9 currmove e2e4 currmovenumber 1")).toBeNull();
  expect(parseInfo("info string NNUE evaluation using nn-5af11540bbfe.nnue")).toBeNull();
});

it("ignores diagnostics that quote an otherwise valid PV", () => {
  const diagnostic = "info string depth 99 multipv 1 score cp 999 pv e2e4";
  expect(parseInfo(diagnostic)).toBeNull();
  expect(collectInfoLines([diagnostic, "info depth 1 multipv 1 score cp 1 pv g1f3"], 3)).toEqual([{ uci: "g1f3", cp: 1 }]);
});

it.each(["upperbound", "lowerbound"])("does not promote a runner-up if rank one is only a %s", (bound) => {
  expect(collectInfoLines([
    `info depth 12 multipv 1 score cp 40 ${bound} pv b1c3`,
    "info depth 12 multipv 2 score cp 35 pv g1f3",
  ], 3)).toEqual([]);
});

it("prefers the highest complete MultiPV depth over a partial higher depth", () => {
  const byDepth = new Map([
    [
      13,
      new Map([
        [1, { uci: "b1c3", cp: 40 }],
        [2, { uci: "g1f3", cp: 35 }],
        [3, { uci: "d2d4", cp: 20 }],
      ]),
    ],
    // Node budget ran out after depth 14 swapped the top move, before multipv 2 and 3 printed.
    [14, new Map([[1, { uci: "g1f3", cp: 45 }]])],
  ]);
  expect(selectLines(byDepth, 3)).toEqual([
    { uci: "b1c3", cp: 40 },
    { uci: "g1f3", cp: 35 },
    { uci: "d2d4", cp: 20 },
  ]);
  // A position with only two legal moves returns its highest two-line depth.
  const narrow = new Map([
    [10, new Map([[1, { uci: "e1f1", cp: -10 }], [2, { uci: "e1d1", cp: -50 }]])],
    [11, new Map([[1, { uci: "e1f1", cp: -12 }]])],
  ]);
  expect(selectLines(narrow, 3)).toEqual([
    { uci: "e1f1", cp: -10 },
    { uci: "e1d1", cp: -50 },
  ]);
  // Fallback prefers a depth with rank 1 rather than promoting rank 2 to best move.
  const partialRanks = new Map([
    [10, new Map([[1, { uci: "e2e4", cp: 25 }]])],
    [11, new Map([[2, { uci: "d2d4", cp: 10 }], [3, { uci: "c2c4", cp: 5 }]])],
  ]);
  expect(selectLines(partialRanks, 3)).toEqual([{ uci: "e2e4", cp: 25 }]);
});

it("ignores Stockfish output_pv depth-1 carry-over lines after a deeper depth begins", () => {
  const stream = [
    "info depth 13 multipv 1 score cp 40 nodes 10000 pv b1c3",
    "info depth 13 multipv 2 score cp 35 nodes 10000 pv g1f3",
    "info depth 13 multipv 3 score cp 20 nodes 10000 pv d2d4",
    // Depth 14 starts and promotes g1f3; Stockfish prints un-updated ranks 2..3 at depth 13.
    "info depth 14 multipv 1 score cp 45 nodes 18000 pv g1f3",
    "info depth 13 multipv 2 score cp 40 nodes 18000 pv b1c3",
    "info depth 13 multipv 3 score cp 20 nodes 18000 pv d2d4",
  ];
  expect(collectInfoLines(stream, 3)).toEqual([
    { uci: "b1c3", cp: 40 },
    { uci: "g1f3", cp: 35 },
    { uci: "d2d4", cp: 20 },
  ]);
  // Same protection when depth 14 only emits an aspiration lowerbound before depth 13 carry-over lines.
  const boundStream = [
    "info string NNUE using depth 99 fallback",
    "info depth 13 multipv 1 score cp 40 nodes 10000 pv b1c3",
    "info depth 13 multipv 2 score cp 35 nodes 10000 pv g1f3",
    "info depth 13 multipv 3 score cp 20 nodes 10000 pv d2d4",
    "info depth 14 multipv 1 score cp 55 lowerbound nodes 18000 pv g1f3",
    "info depth 13 multipv 2 score cp 40 nodes 18000 pv b1c3",
    "info depth 13 multipv 3 score cp 20 nodes 18000 pv d2d4",
  ];
  expect(collectInfoLines(boundStream, 3)).toEqual([
    { uci: "b1c3", cp: 40 },
    { uci: "g1f3", cp: 35 },
    { uci: "d2d4", cp: 20 },
  ]);
});

describe("configuration", () => {
  it("runs a native Stockfish unless told otherwise, and says its thresholds aren't calibrated", () => {
    expect(loadConfig({})).toMatchObject({
      engine: { bin: "stockfish", args: [] },
      nodesPerPosition: 200_000,
      maxPositions: 40,
      timeoutMs: 90_000,
      thresholds: { calibrated: false },
    });
  });

  it("needs a token once others can connect", () => {
    const token = "t".repeat(16);
    for (const HOST of ["127.0.0.1", "::1", "localhost", "fly-local-6pn"]) expect(loadConfig({ HOST }).token).toBeNull();
    for (const HOST of ["0.0.0.0", "::", "10.0.0.5", "engine.example", "127.0.0.1.example"]) {
      expect(() => loadConfig({ HOST })).toThrow(/ENGINE_TOKEN/);
      expect(() => loadConfig({ HOST, ENGINE_TOKEN: "" })).toThrow(/ENGINE_TOKEN/);
      expect(loadConfig({ HOST, ENGINE_TOKEN: token }).token).toBe(token);
    }
    expect(() => loadConfig({ ENGINE_TOKEN: "short" })).toThrow();
  });

  it("takes a launcher with arguments, and refuses malformed ones", () => {
    const args = ["-d", "Ubuntu-24.04", "--", "stockfish"];
    expect(loadConfig({ STOCKFISH_BIN: "wsl", STOCKFISH_ARGS: JSON.stringify(args) }).engine).toEqual({ bin: "wsl", args });
    for (const bad of ["-d Ubuntu", '{"a":1}', "[1]"]) expect(() => loadConfig({ STOCKFISH_ARGS: bad })).toThrow(/JSON array/);
  });
});
