/** Proves that a record describes a real game: legal moves, honest clocks, and the ending the position shows. */
import { Chess } from "chess.js";
import { chargeMove, FIRST_MOVE_MS, isCharged, type Clocks } from "#clock";
import { decodeRecord, hashRecordHex, TERMINATION, type GameRecord } from "#record";
import { positionEnd, timeoutEnd } from "#rules";

export type ReplayCheckResult =
  | Readonly<{ ok: true; record: GameRecord; gameHash: string; finalFen: string; san: readonly string[]; clocks: Clocks }>
  | Readonly<{ ok: false; reason: string; ply: number | null }>;

const no = (reason: string, ply: number | null = null): ReplayCheckResult => ({ ok: false, reason, ply });

/** Never throws: malformed bytes come back as `ok: false` too. */
export function verifyRecordReplay(bytes: Uint8Array): ReplayCheckResult {
  let record: GameRecord;
  let chess: Chess;
  try {
    record = decodeRecord(bytes);
    chess = new Chess(record.startFen);
  } catch (error) {
    return no(error instanceof Error ? error.message : "unreadable record");
  }
  const { plies, result, termination, tailMs } = record;
  const toMove = () => (chess.turn() === "w" ? "white" : "black");
  const clocks = { white: record.baseMs, black: record.baseMs };
  const san: string[] = [];

  for (const [i, { uci, elapsedMs }] of plies.entries()) {
    const ply = i + 1;
    if (positionEnd(chess, i)) return no("the game was already over", ply);
    const mover = toMove();
    const left = chargeMove(ply, clocks[mover], elapsedMs, record.incrementMs);
    if (left === null) return no("the flag had already fallen", ply);
    clocks[mover] = left;
    try {
      const move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      // `chess.js` ignores a promotion letter on a move that doesn't promote.
      if (move.lan !== uci) return no("illegal move", ply);
      san.push(move.san);
    } catch {
      return no("illegal move", ply);
    }
  }

  const next = toMove();
  const charged = isCharged(plies.length + 1);
  const left = charged ? clocks[next] : FIRST_MOVE_MS;
  const shown = positionEnd(chess, plies.length);
  if (shown) {
    if (shown.termination !== termination) return no("the final position ended the game another way");
    if (shown.result !== result) return no("the result doesn't match the final position");
    if (tailMs !== 0) return no("nobody was to move, so tail_ms must be 0");
  } else {
    switch (termination) {
      case TERMINATION.TIMEOUT:
      case TERMINATION.TIMEOUT_NO_MATERIAL: {
        if (!charged) return no("no clock was running yet");
        if (tailMs !== left) return no("a timeout must use exactly the time that was left");
        const expected = timeoutEnd(chess, next);
        if (expected.termination !== termination || expected.result !== result) {
          return no("the timeout has the wrong result for this position");
        }
        break;
      }
      case TERMINATION.NO_FIRST_MOVE:
        if (charged) return no("both players had already moved");
        if (tailMs !== FIRST_MOVE_MS) return no("tail_ms must be the whole first-move time");
        break;
      case TERMINATION.RESIGNATION:
      case TERMINATION.ABANDONMENT:
      case TERMINATION.AGREEMENT:
      case TERMINATION.SERVER_ABORT:
        if (termination === TERMINATION.ABANDONMENT && !charged) return no("no clock was running yet");
        // With no time left the flag had fallen first, just as in `chargeMove`.
        if (tailMs >= left) return no("the clock had already run out");
        break;
      default:
        return no("the final position doesn't show this ending");
    }
  }
  return { ok: true, record, gameHash: hashRecordHex(bytes), finalFen: chess.fen(), san, clocks };
}
