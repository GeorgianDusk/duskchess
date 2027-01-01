/** The finished game, checked in this browser: every move, every clock, the ending and the hash (§4.2). */
import { recordToPgn, verifyRecordReplay, ZERO_32, type GameRecord } from "@duskchess/game-record";
import { TIME_CONTROLS, type MatchRecordResponse, type MatchView } from "@duskchess/protocol";

export type RecordCheck = Readonly<{ ok: true; record: GameRecord; bytes: Uint8Array<ArrayBuffer>; gameHash: string }> | Readonly<{ ok: false; why: string }>;

const bytesOf = (base64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

export function checkRecord(reply: MatchRecordResponse, view: MatchView): RecordCheck {
  const no = (why: string): RecordCheck => ({ ok: false, why });
  const bytes = bytesOf(reply.record);
  const replay = verifyRecordReplay(bytes);
  if (!replay.ok) return no(`The record isn’t a valid game: ${replay.reason}${replay.ply ? ` (move ${replay.ply})` : ""}.`);
  const { record, gameHash } = replay;
  if (gameHash !== reply.gameHash || gameHash !== view.end?.gameHash) return no("The record has another hash than the server announced.");
  if (record.serverMatchId !== view.matchId) return no("The record belongs to another game.");
  if (record.matchId !== (view.escrow?.escrowMatchId ?? ZERO_32) || record.contractId !== (view.escrow?.contractId ?? ZERO_32)) {
    return no("The record belongs to another $DUSK match.");
  }
  const control = TIME_CONTROLS[view.time];
  if (record.baseMs !== control.baseMs || record.incrementMs !== control.incrementMs) {
    return no("The record has another time control than the game you played.");
  }
  if (record.result !== view.end.result || record.termination !== view.end.termination) return no("The record shows another result.");
  const same =
    record.plies.length === view.moves.length &&
    record.plies.every((ply, i) => ply.uci === view.moves[i]?.uci && ply.elapsedMs === view.moves[i]?.elapsedMs);
  if (!same) return no("The record has other moves than the game you saw.");
  return { ok: true, record, bytes, gameHash };
}

/** Written here from the checked record, not taken from the server. */
export const pgnOf = (record: GameRecord, view: MatchView, site: string): string =>
  recordToPgn(record, { Site: site, White: view.white, Black: view.black });

export function download(name: string, content: BlobPart, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
