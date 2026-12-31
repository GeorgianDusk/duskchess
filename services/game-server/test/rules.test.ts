/** Every row of the §2.3 rules table that needs no socket. Timers and disconnects are in casual.test.ts. */
import { canWinOnTime, decodeRecord, TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { TIME_CONTROL_NAMES, TIME_CONTROLS } from "@duskchess/protocol";
import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import { elapsedMs } from "../src/clock.ts";
import { FIRST_MOVE_MS, Game, STANDARD_FEN, type GameEnd } from "../src/rules.ts";

const setup = (change: Partial<Game["setup"]> = {}): Game["setup"] => ({
  startFen: STANDARD_FEN,
  baseMs: 180_000,
  incrementMs: 0,
  startedAtMs: 1_798_761_600_000,
  serverMatchId: "00112233-4455-6677-8899-aabbccddeeff",
  ...change,
});

/** Plays every move and returns the game with the ending the last one caused. */
function played(moves: string, change: Partial<Game["setup"]> = {}, usedMs = 100): { game: Game; end: GameEnd | null } {
  const game = new Game(setup(change));
  let end: GameEnd | null = null;
  for (const uci of moves.split(/\s+/).filter(Boolean)) {
    const next = game.prepare(uci, usedMs);
    if (!next) throw new Error(`${uci} was refused at ply ${game.ply + 1}`);
    game.play(next);
    end = next.end;
  }
  return { game, end };
}

/** The record the server would store has to pass the check that browsers run. */
function expectReplay(game: Game, end: GameEnd, tailMs = 0): void {
  const { record, gameHash } = game.finish(end, tailMs);
  expect(verifyRecordReplay(record)).toMatchObject({ ok: true, gameHash, record: { ...end } });
}

describe("endings on the board", () => {
  it.each<[string, string, string, GameEnd]>([
    ["checkmate by White", STANDARD_FEN, "e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7", { result: 1, termination: T.CHECKMATE }],
    ["checkmate by Black", STANDARD_FEN, "f2f3 e7e5 g2g4 d8h4", { result: 2, termination: T.CHECKMATE }],
    ["checkmate on the 100th half-move", "7k/8/6K1/8/8/8/8/R7 w - - 99 80", "a1a8", { result: 1, termination: T.CHECKMATE }],
    ["stalemate", "7k/8/5KQ1/8/8/8/8/8 w - - 0 1", "g6f7", { result: 3, termination: T.STALEMATE }],
    ["stalemate on the 100th half-move", "7k/8/5KQ1/8/8/8/8/8 w - - 99 80", "g6f7", { result: 3, termination: T.STALEMATE }],
    ["king against king", "7k/8/8/8/8/8/1q6/K7 w - - 0 1", "a1b2", { result: 3, termination: T.INSUFFICIENT_MATERIAL }],
    ["bishop against king", "7k/8/8/8/8/2B5/1q6/K7 w - - 0 1", "a1b2", { result: 3, termination: T.INSUFFICIENT_MATERIAL }],
    ["knight against king", "7k/8/8/8/8/2N5/1q6/K7 w - - 0 1", "a1b2", { result: 3, termination: T.INSUFFICIENT_MATERIAL }],
    ["bishops all on one colour", "5b1k/8/8/8/8/2B5/1q6/K7 w - - 0 1", "a1b2", { result: 3, termination: T.INSUFFICIENT_MATERIAL }],
    ["threefold repetition", STANDARD_FEN, "g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8", { result: 3, termination: T.THREEFOLD }],
    ["the 100th half-move without a pawn or a capture", "7k/8/8/8/8/8/1R6/K7 w - - 99 80", "b2b3", { result: 3, termination: T.FIFTY_MOVES }],
  ])("%s", (_, startFen, moves, expected) => {
    const { game, end } = played(moves, { startFen });
    expect(end).toEqual(expected);
    expect(game.prepare("a1a2", 0)).toBeNull();
    expectReplay(game, expected);
  });

  it.each<[string, string, string]>([
    ["bishops on both colours", "2b4k/8/8/8/8/2B5/1q6/K7 w - - 0 1", "a1b2"],
    ["two knights", "7k/8/8/8/8/2N5/1q6/K1N5 w - - 0 1", "a1b2"],
    ["the second repetition", STANDARD_FEN, "g1f3 g8f6 f3g1 f6g8"],
    ["the 99th half-move", "7k/8/8/8/8/8/1R6/K7 w - - 98 80", "b2b3"],
    // The same squares, but castling was still possible the first time.
    ["a position whose castling rights changed", "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1", "e1d1 e8d8 d1e1 d8e8 e1d1 e8d8 d1e1 d8e8"],
  ])("%s doesn't end the game", (_, startFen, moves) => {
    expect(played(moves, { startFen }).end).toBeNull();
  });

  it("counts a repetition only with the same en passant rights", () => {
    // After 1. e4 the capture on e3 is possible at first and gone when the squares come round again.
    const start = "4k3/8/8/8/3p4/8/4P3/4K3 w - - 0 1";
    const shuffle = "e8d8 e1d1 d8e8 d1e1";
    // The squares after 1. e4 come round for the third time here, but the first time had another right.
    expect(played(`e2e4 ${shuffle} ${shuffle}`, { startFen: start }).end).toBeNull();
    expect(played(`e2e4 ${shuffle} ${shuffle} e8d8`, { startFen: start }).end).toMatchObject({ termination: T.THREEFOLD });
  });

  it("draws at 600 plies", { timeout: 60_000 }, () => {
    // Knights tour, and a pawn moves now and then, so neither repetition nor 50 moves ends it first.
    const game = new Game(setup({ baseMs: 600_000 }));
    let end: GameEnd | null = null;
    let seed = 7;
    while (!end) {
      const half = Number(game.fen.split(" ")[4]);
      const moves = new Chess(game.fen).moves({ verbose: true });
      seed = (seed * 48_271) % 2_147_483_647;
      // Quiet piece moves first, pawn moves once the counter gets high, and anything legal if need be.
      const rank = (m: (typeof moves)[number]): number =>
        m.isCapture() || m.isPromotion() ? 2 : (m.piece === "p") === half > 80 ? 0 : 1;
      const ordered = moves
        .map((m, i) => ({ uci: m.lan, order: rank(m) * 1_000 + ((i + seed) % moves.length) }))
        .sort((a, b) => a.order - b.order);
      let next = null;
      for (const { uci } of ordered) {
        next = game.prepare(uci, 0);
        if (next && (!next.end || next.end.termination === T.MOVE_CAP)) break;
        next = null;
      }
      if (!next) throw new Error(`stuck at ply ${game.ply}`);
      game.play(next);
      end = next.end;
    }
    expect(game.ply).toBe(600);
    expect(end).toEqual({ result: 3, termination: T.MOVE_CAP });
    expect(game.finish(end, 0).record).toHaveLength(5_580);
    expectReplay(game, end);
  });
});

describe("clocks", () => {
  it("knows the five time controls", () => {
    for (const name of TIME_CONTROL_NAMES) {
      const game = new Game(setup(TIME_CONTROLS[name]));
      expect(game.clocks).toEqual({ white: TIME_CONTROLS[name].baseMs, black: TIME_CONTROLS[name].baseMs });
    }
  });

  it("rounds down to whole milliseconds and never charges a negative time", () => {
    expect(elapsedMs(1_000_000n, 2_999_999n)).toBe(1);
    expect(elapsedMs(5n, 4n)).toBe(0);
  });

  it("records plies 1 and 2 without charging them or adding an increment", () => {
    const { game } = played("e2e4 e7e5", TIME_CONTROLS["2+1"], 15_000);
    expect(game.clocks).toEqual({ white: 120_000, black: 120_000 });
    expect(game.moves.map((m) => m.elapsedMs)).toEqual([15_000, 15_000]);
    expect(game.charged).toBe(true);
  });

  it("charges from ply 3 on, then adds the increment", () => {
    const { game } = played("e2e4 e7e5 g1f3 b8c6", TIME_CONTROLS["2+1"], 3_000);
    expect(game.clocks).toEqual({ white: 118_000, black: 118_000 });
  });

  it("refuses a first move at or after 60 s and voids the game", () => {
    for (const moves of ["", "e2e4"]) {
      const { game } = played(moves);
      expect(game.limitMs).toBe(FIRST_MOVE_MS);
      const uci = moves ? "e7e5" : "e2e4";
      for (const late of [FIRST_MOVE_MS, FIRST_MOVE_MS + 1]) expect(game.prepare(uci, late)).toBeNull();
      expect(game.prepare(uci, FIRST_MOVE_MS - 1)).not.toBeNull();
      expect(game.timeUp()).toEqual({ result: 4, termination: T.NO_FIRST_MOVE });
      expectReplay(game, game.timeUp(), FIRST_MOVE_MS);
    }
  });

  it("loses on time with exactly what was left as the tail", () => {
    const { game } = played("e2e4 e7e5 g1f3", {}, 2_000);
    expect(game.limitMs).toBe(180_000);
    // At 0 the flag is down, for a move as well as for the timer.
    for (const late of [180_000, 180_001]) expect(game.prepare("b8c6", late)).toBeNull();
    expect(game.prepare("b8c6", 179_999)).toMatchObject({ clockMs: 1 });
    expect(game.timeUp()).toEqual({ result: 1, termination: T.TIMEOUT });
    // However late the timer fired, the record says how much time there was.
    expectReplay(game, game.timeUp(), 180_250);
    expect(decodeRecord(game.finish(game.timeUp(), 180_250).record).tailMs).toBe(180_000);
  });
});

describe("running out of time when the opponent can't mate", () => {
  /** White: `mine`. Black: `theirs`. Can White still win on time? */
  it.each<[string, string, string, boolean]>([
    ["a bare king", "", "q", false],
    ["a bare king against pawns", "", "ppp", false],
    ["a pawn", "P", "", true],
    ["a rook", "R", "q", true],
    ["a queen", "Q", "q", true],
    ["a lone knight against a bare king", "N", "", false],
    ["a lone knight against a queen", "N", "q", false],
    ["a lone knight against two queens", "N", "qq", false],
    ["a lone knight against a rook", "N", "r", true],
    ["a lone knight against a bishop", "N", "b", true],
    ["a lone knight against a knight", "N", "n", true],
    ["a lone knight against a pawn", "N", "p", true],
    ["a lone knight against a queen and a pawn", "N", "qp", true],
    ["two knights against a bare king", "NN", "", true],
    ["a bishop and a knight", "BN", "", true],
    ["a lone bishop against a bare king", "B", "", false],
    ["a lone bishop against a queen", "B", "q", false],
    ["a lone bishop against a rook", "B", "r", false],
    ["a lone bishop against a knight", "B", "n", true],
    ["a lone bishop against a pawn", "B", "p", true],
    ["a lone bishop against a bishop on its own colour", "B", "=", false],
    ["a lone bishop against a bishop on the other colour", "B", "b", true],
    ["two bishops on one colour against a bare king", "B=", "", false],
    ["two bishops on one colour against a rook", "B=", "r", false],
    ["two bishops on both colours", "BO", "", true],
  ])("%s", (_, mine, theirs, wins) => {
    // B stands on c3 (dark). "=" means another dark square, and "O" or a black "b" means a light one.
    const board = new Map<string, string>([["a1", "K"], ["h8", "k"]]);
    const free = ["e4", "g4", "e6", "c6"].values();
    const dark = ["g3", "e5"].values();
    const light = ["f3", "d5"].values();
    for (const piece of mine) board.set(piece === "B" ? "c3" : piece === "=" ? dark.next().value! : piece === "O" ? light.next().value! : free.next().value!, piece === "=" || piece === "O" ? "B" : piece);
    for (const piece of theirs) board.set(piece === "=" ? dark.next().value! : piece === "b" ? light.next().value! : free.next().value!, piece === "=" ? "b" : piece);
    const rows = [8, 7, 6, 5, 4, 3, 2, 1].map((rank) =>
      [..."abcdefgh"].map((file) => board.get(`${file}${rank}`) ?? "1").join("").replace(/1+/g, (run) => String(run.length))
    );
    const chess = new Chess(`${rows.join("/")} b - - 0 1`);
    expect(canWinOnTime(chess, "white")).toBe(wins);
  });

  it("is a draw in the record, and a win where mate is possible", () => {
    const bare = played("a1b1 h8g8", { startFen: "7k/8/8/8/8/8/4q3/K7 w - - 0 1" }).game;
    const lost = played("a1b1 h8g8 b1a1", { startFen: "7k/8/8/8/8/8/4q3/K7 w - - 0 1" }).game;
    expect(bare.timeUp()).toEqual({ result: 2, termination: T.TIMEOUT });
    expect(lost.timeUp()).toEqual({ result: 3, termination: T.TIMEOUT_NO_MATERIAL });
    expectReplay(bare, bare.timeUp(), bare.limitMs);
    expectReplay(lost, lost.timeUp(), lost.limitMs);
  });
});

describe("moves", () => {
  it.each([
    ["an illegal move", "e2e5"],
    ["a move for the other side", "e7e5"],
    ["a promotion letter on an ordinary move", "e2e4q"],
    ["nonsense", "zz"],
  ])("refuses %s and changes nothing", (_, uci) => {
    const { game } = played("");
    expect(game.prepare(uci, 5)).toBeNull();
    expect([game.fen, game.ply]).toEqual([STANDARD_FEN, 0]);
  });

  it("needs the promotion piece, and takes any of the four", () => {
    const { game } = played("", { startFen: "7k/P7/8/8/8/8/8/K7 w - - 0 1" });
    expect(game.prepare("a7a8", 5)).toBeNull();
    expect([..."qrbn"].map((piece) => game.prepare(`a7a8${piece}`, 5)?.san)).toEqual(["a8=Q+", "a8=R+", "a8=B", "a8=N"]);
  });

  it("castles in UCI king moves", () => {
    const { game } = played("e2e4 e7e5 g1f3 g8f6 f1c4 f8c5 e1g1 e8g8");
    expect(game.moves.slice(-2).map((m) => m.san)).toEqual(["O-O", "O-O"]);
  });

  it("works a move out without playing it", () => {
    const { game } = played("e2e4");
    const before = game.fen;
    expect(game.prepare("e7e5", 5)).toMatchObject({ ply: 2, mover: "black", san: "e5" });
    expect([game.fen, game.ply]).toEqual([before, 1]);
  });

  it("rebuilds the same game from its stored moves", () => {
    const { game } = played("g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1", {}, 1_234);
    const again = new Game(game.setup, game.moves);
    expect([again.fen, again.clocks, again.moves]).toEqual([game.fen, game.clocks, game.moves]);
    // The repetition count comes back too.
    expect(again.prepare("f6g8", 0)!.end).toMatchObject({ termination: T.THREEFOLD });
    expect(() => new Game(game.setup, [{ uci: "e2e5", elapsedMs: 0 }])).toThrow(/ply 1/);
  });
});
