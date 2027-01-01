/** Database rows as the messages players see. */
import { timeControlOf, type EscrowView, type InviteView, type MatchView, type Outcome, type SeekCard } from "@duskchess/protocol";
import type { Queryable } from "./db.ts";
import { FIRST_MOVE_MS, opponentOf, type Color } from "./rules.ts";
import { loadBinding, loadJob, loadMoves, type BindingRow, type FullMatch, type JobRow, type SeekWithHandle } from "./store.ts";

const SIDES = { WHITE: "white", BLACK: "black", RANDOM: "random" } as const;
export const OUTCOME_NAMES = { 1: "WhiteWin", 2: "BlackWin", 3: "Draw", 4: "Void" } as const satisfies Record<number, Outcome>;

export const seekCard = (seek: SeekWithHandle): SeekCard => ({
  seekId: seek.id,
  code: seek.code,
  version: seek.version,
  handle: seek.handle,
  avatar: seek.avatar,
  pinned: seek.pinned,
  kind: seek.kind,
  time: timeControlOf(seek.base_ms, seek.increment_ms),
  side: SIDES[seek.creator_side],
  stakeLux: seek.stake_lux,
  expiresAt: seek.expires_at.getTime(),
});

export function inviteView(seek: SeekWithHandle): InviteView {
  const { version: _version, pinned: _pinned, ...card } = seekCard(seek);
  const expired = seek.status === "OPEN" && seek.expires_at.getTime() <= Date.now();
  return { ...card, status: expired ? "EXPIRED" : seek.status };
}

/** Which side this session plays, or null for anyone else. */
export const colorIn = (match: Pick<FullMatch, "white_session_id" | "black_session_id">, sessionId: string): Color | null =>
  match.white_session_id === sessionId ? "white" : match.black_session_id === sessionId ? "black" : null;

export function escrowView(match: FullMatch, binding: BindingRow, job: JobRow | null, you: Color): EscrowView {
  return {
    contractId: binding.contract_id.toString("hex"),
    escrowMatchId: binding.escrow_match_id.toString("hex"),
    salt: binding.salt.toString("hex"),
    opponentAccount: (you === "white" ? match.black_account : match.white_account) ?? "",
    creator: binding.creator_side === "White" ? "white" : "black",
    stakeLux: binding.stake_lux,
    state: binding.state,
    settlementDeadline: binding.settlement_deadline === null ? null : Number(binding.settlement_deadline),
    settlement: job && {
      step: job.step,
      outcome: job.outcome && OUTCOME_NAMES[job.outcome],
      gameHash: job.game_hash.toString("hex"),
      verifySignature: job.verify_sig,
      settleSignature: job.settle_sig,
    },
  };
}

export const playerProfiles = (match: FullMatch) => ({
  white: match.white_handle,
  black: match.black_handle,
  whiteAvatar: match.white_avatar,
  blackAvatar: match.black_avatar,
});

/** A match that isn't being played right now, straight from the database. */
export async function storedView(db: Queryable, match: FullMatch, you: Color, isOnline: (sessionId: string) => boolean): Promise<MatchView> {
  const [moves, binding, job] = await Promise.all([
    loadMoves(db, match.id),
    match.kind === "STAKED" ? loadBinding(db, match.id) : null,
    match.kind === "STAKED" ? loadJob(db, match.id) : null,
  ]);
  const checking = match.phase === "READY_CHECK";
  return {
    matchId: match.id,
    phase: match.phase,
    you,
    ...playerProfiles(match),
    kind: match.kind,
    time: timeControlOf(match.base_ms, match.increment_ms),
    startFen: match.start_fen,
    ply: match.ply,
    moves: moves.map((m) => ({ uci: m.uci, san: m.san, elapsedMs: m.elapsed_ms })),
    clocks: { white: match.white_ms, black: match.black_ms, running: null },
    // Nobody runs this game yet, so the full first-move window is available.
    firstMoveLeftMs: match.phase === "LIVE" && match.ply < 2 ? FIRST_MOVE_MS : null,
    drawOffer: null,
    opponentOnline: isOnline(opponentOf(you) === "white" ? match.white_session_id : match.black_session_id),
    pausedByServer: match.phase === "LIVE",
    readyDeadline: checking ? (match.ready_deadline?.getTime() ?? null) : null,
    readyStakeLux: checking && match.kind === "STAKED" ? match.stake_lux : null,
    ready: { white: match.white_ready, black: match.black_ready },
    end:
      match.result && match.termination && match.game_hash
        ? { result: match.result, termination: match.termination, gameHash: match.game_hash.toString("hex") }
        : null,
    escrow: binding && escrowView(match, binding, job, you),
  };
}
