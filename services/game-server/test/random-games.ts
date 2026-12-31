/** Random legal games, played by the server's own `Game`, then replayed from nothing but their bytes. */
import { decodeRecord, encodeRecord, hashRecordHex, TERMINATION as T, verifyRecordReplay } from "@duskchess/game-record";
import { TIME_CONTROL_NAMES, TIME_CONTROLS } from "@duskchess/protocol";
import { Chess } from "chess.js";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { Game, opponentOf, STANDARD_FEN, winFor, type GameEnd } from "../src/rules.ts";

/** mulberry32: the same seed gives the same games on every machine. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

export function randomGames(count: number, seed: number): void {
  it(`${count} random games (seed ${seed}) replay to the same hash`, { timeout: 120_000 }, () => {
    const next = random(seed);
    const pick = <V>(from: readonly V[]): V => from[Math.floor(next() * from.length)]!;
    const endings = new Map<number, number>();

    for (let n = 0; n < count; n++) {
      const staked = next() < 0.5;
      const id = (byte: number): string => byte.toString(16).padStart(2, "0").repeat(32);
      const game = new Game({
        startFen: STANDARD_FEN,
        ...TIME_CONTROLS[pick(TIME_CONTROL_NAMES)],
        startedAtMs: 1_798_761_600_000 + n,
        serverMatchId: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
        contractId: staked ? id(0xce) : null,
        escrowMatchId: staked ? id(n % 255) : null,
      });
      // One game in five runs until the board or a clock ends it. The rest stop somewhere before that.
      const stopAt = next() < 0.2 ? 600 : Math.floor(next() * 90);
      const board = new Chess();
      let end: GameEnd | null = null;
      let tail = 0;
      while (!end) {
        const limit = game.limitMs;
        if (game.ply >= stopAt) {
          tail = Math.floor(next() * limit);
          end = pick<GameEnd>([
            { result: winFor(opponentOf(game.turn)), termination: T.RESIGNATION },
            ...(game.charged ? [{ result: winFor(game.turn), termination: T.ABANDONMENT }] : []),
            { result: 3, termination: T.AGREEMENT },
            { result: 4, termination: T.SERVER_ABORT },
          ]);
          break;
        }
        const used = Math.floor(next() ** 4 * limit * 0.4);
        if (next() < 0.004) {
          end = game.timeUp();
          tail = limit;
          break;
        }
        // One piece's moves at a time. Listing everybody's on every ply would be most of the running time.
        const mine = board.board().flat().filter((piece) => piece?.color === board.turn());
        let options: string[] = [];
        while (options.length === 0) {
          const { square } = mine.splice(Math.floor(next() * mine.length), 1)[0]!;
          options = board.moves({ square, verbose: true }).map((m) => m.lan);
        }
        const uci = pick(options);
        board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        const move = game.prepare(uci, used);
        if (!move) throw new Error(`game ${n}: ${uci} was refused at ply ${game.ply + 1}`);
        game.play(move);
        end = move.end;
      }
      endings.set(end.termination, (endings.get(end.termination) ?? 0) + 1);

      const { record, gameHash } = game.finish(end, tail);
      const replay = verifyRecordReplay(record);
      // Compared by hand: one assertion per game keeps 500 games fast.
      const same =
        replay.ok &&
        replay.gameHash === gameHash &&
        replay.finalFen === game.fen &&
        replay.clocks.white === game.clocks.white &&
        replay.clocks.black === game.clocks.black &&
        createHash("sha256").update(record).digest("hex") === gameHash &&
        hashRecordHex(encodeRecord(decodeRecord(record))) === gameHash;
      if (!same) expect.fail(`game ${n} doesn't replay: ${JSON.stringify(replay).slice(0, 300)}`);
      // Every fourth game is also rebuilt from its moves, as a restarted server would do it.
      if (n % 4) continue;
      const again = new Game(game.setup, game.moves).finish(end, tail);
      if (again.gameHash !== gameHash) expect.fail(`game ${n} hashes differently the second time`);
    }
    // A generator that only ever resigned would prove little.
    expect(endings.size).toBeGreaterThanOrEqual(6);
  });
}
