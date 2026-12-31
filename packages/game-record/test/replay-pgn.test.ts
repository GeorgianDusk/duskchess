import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import {
  decodeRecord,
  chargeMove,
  clocksAfter,
  encodeRecord,
  hashRecordHex,
  recordToPgn,
  verifyRecordReplay,
  type GameRecord,
} from "../src/index.ts";
import { casual, GOLDEN, GOLDEN_CASUAL, moves, NO_MOVE } from "./games.ts";

const OPENING = moves("e2e4 e7e5 g1f3 b8c6");
/** White has a bare king and is to move after two plies. */
const BARE = "4k3/8/8/8/8/8/4q3/K7 w - - 0 1";

describe("verifyRecordReplay accepts", () => {
  it.each<[string, Uint8Array]>([
    ["the golden game", encodeRecord(GOLDEN)],
    ["a move with 1 ms left", casual({ result: 2, termination: 2, tailMs: 0, plies: [...OPENING.slice(0, 2), { uci: "g1f3", elapsedMs: 179_999 }] })],
    ["first moves with 1 ms left", casual({ result: 2, termination: 2, tailMs: 0, plies: moves("e2e4 e7e5", 59_999) })],
    ["the casual golden game", encodeRecord(GOLDEN_CASUAL)],
    ["no first move at all", encodeRecord(NO_MOVE)],
    ["no reply to the first move", casual({ result: 4, termination: 12, tailMs: 60_000, plies: moves("e2e4") })],
    ["a resignation with 1 ms left", casual({ result: 2, termination: 2, tailMs: 178_999, plies: OPENING })],
    ["a resignation before any move", casual({ result: 2, termination: 2, tailMs: 5_000, plies: [] })],
    ["an abandonment", casual({ result: 1, termination: 4, tailMs: 45_000, plies: OPENING })],
    ["an agreed draw", casual({ result: 3, termination: 9, tailMs: 10, plies: OPENING })],
    ["a server abort", casual({ result: 4, termination: 13, tailMs: 0, plies: OPENING })],
    ["White's flag falling", casual({ result: 2, termination: 3, tailMs: 179_000, plies: OPENING })],
    [
      "a flag against a bare king",
      casual({ startFen: BARE, result: 3, termination: 10, tailMs: 180_000, plies: moves("a1b1 e8d8 b1c1").slice(0, 3) }),
    ],
    [
      "threefold repetition",
      casual({ result: 3, termination: 7, plies: moves("g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8") }),
    ],
    [
      "stalemate",
      casual({ startFen: "7k/8/5KQ1/8/8/8/8/8 w - - 0 1", result: 3, termination: 5, plies: moves("g6f7") }),
    ],
    [
      "bare kings",
      casual({ startFen: "7k/8/8/8/8/8/1q6/K7 w - - 0 1", result: 3, termination: 6, plies: moves("a1b2") }),
    ],
    [
      "the 50-move rule",
      casual({ startFen: "7k/8/8/8/8/8/1R6/K7 w - - 99 80", result: 3, termination: 8, plies: moves("b2b3") }),
    ],
  ])("%s", (_, bytes) => {
    expect(verifyRecordReplay(bytes)).toMatchObject({ ok: true, gameHash: hashRecordHex(bytes) });
  });

  it("the golden game with its clocks, moves and final position", () => {
    expect(verifyRecordReplay(encodeRecord(GOLDEN))).toMatchObject({
      san: ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"],
      clocks: { white: 180_000 - 2_100 - 1_800 - 3_000, black: 180_000 - 1_500 - 2_400 },
      finalFen: "r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4",
    });
  });
});

describe("verifyRecordReplay refuses", () => {
  const golden = (change: Partial<GameRecord>) => encodeRecord({ ...GOLDEN, ...change });
  const slow = (at: number, elapsedMs: number) => OPENING.map((ply, i) => (i === at ? { ...ply, elapsedMs } : ply));

  it.each<[string, Uint8Array, RegExp, number | null]>([
    ["bytes that aren't a record", new Uint8Array(300), /domain/, null],
    ["a start position chess.js can't load", casual({ startFen: "8/8/8/8/8/8/8/8 w - - 0 1", plies: [] }), /king/i, null],
    ["an illegal move", golden({ plies: [...GOLDEN.plies.slice(0, 2), { uci: "d1h6", elapsedMs: 0 }] }), /illegal/, 3],
    ["a move for the wrong side", golden({ plies: moves("e2e4 d2d4") }), /illegal/, 2],
    ["a promotion letter on an ordinary move", golden({ plies: moves("e2e4q") }), /illegal/, 1],
    [
      "a pawn reaching the last rank without promoting",
      casual({ startFen: "7k/P7/8/8/8/8/8/K7 w - - 0 1", result: 1, termination: 2, plies: moves("a7a8") }),
      /illegal/,
      1,
    ],
    ["a move after mate", golden({ plies: [...GOLDEN.plies, { uci: "e8f7", elapsedMs: 0 }] }), /already over/, 8],
    ["1 ms more than the clock held", casual({ result: 1, termination: 2, plies: slow(2, 180_001) }), /already fallen/, 3],
    ["exactly the time the clock held", casual({ result: 1, termination: 2, plies: slow(2, 180_000) }), /already fallen/, 3],
    ["a first move after 60 s", casual({ result: 1, termination: 2, plies: slow(0, 60_001) }), /already fallen/, 1],
    ["a first move at exactly 60 s", casual({ result: 1, termination: 2, plies: slow(0, 60_000) }), /already fallen/, 1],
    ["a reply at exactly 60 s", casual({ result: 1, termination: 2, plies: slow(1, 60_000) }), /already fallen/, 2],
    ["a tail longer than the clock", casual({ result: 1, termination: 2, tailMs: 179_001, plies: OPENING }), /already run out/, null],
    ["mate that isn't there", golden({ plies: GOLDEN.plies.slice(0, 6) }), /doesn't show/, null],
    ["mate credited to the mated player", golden({ result: 2 }), /result doesn't match/, null],
    ["mate recorded as a resignation", golden({ termination: 2 }), /another way/, null],
    ["a tail after mate", golden({ tailMs: 1 }), /tail_ms must be 0/, null],
    ["a timeout with time left", casual({ result: 2, termination: 3, tailMs: 178_999, plies: OPENING }), /exactly/, null],
    ["a timeout won by the player who ran out", casual({ result: 1, termination: 3, tailMs: 179_000, plies: OPENING }), /wrong result/, null],
    ["a timeout before any clock ran", casual({ result: 2, termination: 3, tailMs: 180_000, plies: [] }), /no clock/, null],
    ["a drawn timeout against real material", casual({ result: 3, termination: 10, tailMs: 179_000, plies: OPENING }), /wrong result/, null],
    ["abandonment before White moves", casual({ result: 2, termination: 4, tailMs: 45_000, plies: [] }), /no clock/, null],
    ["abandonment before Black moves", casual({ result: 1, termination: 4, tailMs: 45_000, plies: moves("e2e4") }), /no clock/, null],
    ["a missing first move after both moved", casual({ result: 4, termination: 12, tailMs: 60_000, plies: OPENING }), /already moved/, null],
    ["a missing first move before 60 s", casual({ result: 4, termination: 12, tailMs: 59_999, plies: [] }), /whole first-move/, null],
    ["a move cap at ply 4", casual({ result: 3, termination: 11, plies: OPENING }), /doesn't show/, null],
    ["a threefold that isn't there", casual({ result: 3, termination: 7, plies: OPENING }), /doesn't show/, null],
  ])("%s", (_, bytes, reason, ply) => {
    expect(verifyRecordReplay(bytes)).toEqual({ ok: false, reason: expect.stringMatching(reason), ply });
  });
});

describe("a tail of exactly the time that was left", () => {
  /** White has used 1 s of 180 before the last ply, and nobody has moved in the other one. */
  const ends = [
    ["a resignation", 2, 2],
    ["an abandonment", 2, 4],
    ["an agreed draw", 3, 9],
    ["a server abort", 4, 13],
  ] as const;
  it.each(ends)("is a flag and not %s", (_, result, termination) => {
    for (const [plies, left] of [[OPENING, 179_000], [[], 60_000]] as const) {
      if (termination === 4 && !plies.length) continue; // Abandonment requires both first moves.
      const check = (tailMs: number) => verifyRecordReplay(casual({ result, termination, tailMs, plies }));
      expect(check(left - 1)).toMatchObject({ ok: true });
      for (const tailMs of [left, left + 1]) expect(check(tailMs)).toEqual({ ok: false, reason: "the clock had already run out", ply: null });
    }
  });

  it("is what every end on time has to have", () => {
    const check = (result: 2 | 4, termination: 3 | 12, tailMs: number, plies = OPENING) => verifyRecordReplay(casual({ result, termination, tailMs, plies })).ok;
    expect([178_999, 179_000, 179_001].map((tailMs) => check(2, 3, tailMs))).toEqual([false, true, false]);
    expect([59_999, 60_000, 60_001].map((tailMs) => check(4, 12, tailMs, []))).toEqual([false, true, false]);
  });
});

it("counts mate on the 100th half-move as mate", () => {
  const plies = moves("a1a8");
  const mate = { startFen: "7k/8/6K1/8/8/8/8/R7 w - - 99 80", plies };
  expect(verifyRecordReplay(casual({ ...mate, result: 1, termination: 1 }))).toMatchObject({ ok: true });
  expect(verifyRecordReplay(casual({ ...mate, result: 3, termination: 8 }))).toMatchObject({ ok: false });
});

describe("clocks", () => {
  it("add the increment after the move, and never for the first two plies", () => {
    const plies = [15_000, 19_000, 3_000, 500, 118_000 - 1].map((elapsedMs) => ({ uci: "a2a3", elapsedMs }));
    const at = clocksAfter({ baseMs: 120_000, incrementMs: 1_000, startFen: GOLDEN.startFen, plies });
    expect(at.map((c) => [c.white, c.black])).toEqual([
      [120_000, 120_000],
      [120_000, 120_000],
      [120_000, 120_000],
      [118_000, 120_000],
      [118_000, 120_500],
      [1_001, 120_500],
    ]);
  });

  it("run out at the same millisecond as the server's timer", () => {
    // Every other rule about a flag says "used >= left", so a move that used exactly what was left came too late.
    for (const ply of [1, 2]) {
      expect(chargeMove(ply, 120_000, 59_999, 1_000)).toBe(120_000);
      expect(chargeMove(ply, 120_000, 60_000, 1_000)).toBeNull();
    }
    expect(chargeMove(3, 60_000, 59_999, 0)).toBe(1);
    expect(chargeMove(3, 60_000, 60_000, 0)).toBeNull();
    // The increment comes after the move, so it can't save one that came at 0.
    expect(chargeMove(4, 60_000, 60_000, 1_000)).toBeNull();
    expect(chargeMove(4, 60_000, 59_999, 1_000)).toBe(1_001);
    const plies = [0, 0, 60_000].map((elapsedMs) => ({ uci: "a2a3", elapsedMs }));
    expect(() => clocksAfter({ baseMs: 60_000, incrementMs: 0, startFen: GOLDEN.startFen, plies })).toThrow(/ply 3/);
  });

  it("don't let the increment rescue a flag that already fell", () => {
    const plies = [0, 0, 120_001].map((elapsedMs) => ({ uci: "a2a3", elapsedMs }));
    expect(() => clocksAfter({ baseMs: 120_000, incrementMs: 1_000, startFen: GOLDEN.startFen, plies })).toThrow(/ply 3/);
  });

  it("follow the side to move when Black starts", () => {
    const startFen = GOLDEN.startFen.replace(" w ", " b ");
    const plies = [0, 0, 7_000].map((elapsedMs) => ({ uci: "a7a6", elapsedMs }));
    expect(clocksAfter({ baseMs: 60_000, incrementMs: 0, startFen, plies }).at(-1)).toEqual({ white: 60_000, black: 53_000 });
  });
});

describe("recordToPgn", () => {
  it("writes the golden game with clocks and move times", () => {
    expect(recordToPgn(GOLDEN, { White: "Guest 4821", Black: 'A "quoted" \\ name\n[x]' })).toBe(`[Event "DuskChess staked game (testnet)"]
[Site "DuskChess"]
[Date "2027.01.01"]
[Round "-"]
[White "Guest 4821"]
[Black "A \\"quoted\\" \\\\ name [x]"]
[Result "1-0"]
[UTCDate "2027.01.01"]
[UTCTime "00:00:00"]
[TimeControl "180+0"]
[Termination "normal"]

1. e4 { [%clk 0:03:00] [%emt 0:00:01.200] } 1... e5
{ [%clk 0:03:00] [%emt 0:00:00.900] } 2. Qh5
{ [%clk 0:02:57.900] [%emt 0:00:02.100] } 2... Nc6
{ [%clk 0:02:58.500] [%emt 0:00:01.500] } 3. Bc4
{ [%clk 0:02:56.100] [%emt 0:00:01.800] } 3... Nf6
{ [%clk 0:02:56.100] [%emt 0:00:02.400] } 4. Qxf7#
{ [%clk 0:02:53.100] [%emt 0:00:03] } 1-0
`);
  });

  it("is readable by chess.js, start position included", () => {
    for (const record of [
      GOLDEN,
      { ...GOLDEN, startFen: "7k/8/8/8/8/8/8/R5K1 b - - 0 40", result: 1 as const, termination: 2 as const, plies: moves("h8g7 a1a7 g7f6") },
    ]) {
      const chess = new Chess();
      chess.loadPgn(recordToPgn(record));
      expect(chess.history({ verbose: true }).map((m) => m.lan)).toEqual(record.plies.map((p) => p.uci));
    }
  });

  it("leaves the date open when a record holds a time no calendar has", () => {
    const tags = (startedAtMs: number) => {
      const record = { ...GOLDEN, startedAtMs };
      // Every one of these is a valid record, so none may keep its game from being read.
      expect(decodeRecord(encodeRecord(record)).startedAtMs).toBe(startedAtMs);
      const pgn = recordToPgn(record);
      new Chess().loadPgn(pgn);
      return ["Date", "UTCDate", "UTCTime"].map((name) => new RegExp(`^\\[${name} "(.*)"\\]$`, "m").exec(pgn)![1]);
    };
    expect(tags(0)).toEqual(["1970.01.01", "1970.01.01", "00:00:00"]);
    expect(tags(253_402_300_799_999)).toEqual(["9999.12.31", "9999.12.31", "23:59:59"]);
    const open = ["????.??.??", "????.??.??", "??:??:??"];
    // The first year with five digits, the last one `Date` knows, the next millisecond and the largest number of all.
    for (const ms of [253_402_300_800_000, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER]) expect(tags(ms)).toEqual(open);
  });

  it("marks a void game as unfinished and never lets a header change the result", () => {
    expect(recordToPgn(NO_MOVE, { Result: "1-0" })).toMatch(/\[Result "\*"\][\s\S]*\n\n\*\n$/);
    expect(() => recordToPgn(GOLDEN, { 'Bad"Name': "x" })).toThrow(TypeError);
  });
});
