/** Contract return values, decoded strictly into exact types. */
import { normalizeContractId } from "@dusk-network/connect";
import { hexOfBytes32, toU64, ValueError } from "#values";

export const SIDES = ["White", "Black"] as const;
export type Side = (typeof SIDES)[number];

export const OUTCOMES = ["WhiteWin", "BlackWin", "Draw", "Void"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const MATCH_STATES = [
  "Created",
  "Funded",
  "Verification",
  "Settled",
  "Drawn",
  "Void",
  "Expired",
  "Claimed",
] as const;
export type MatchState = (typeof MATCH_STATES)[number];

export const RESOLUTIONS = ["Pending", "WhiteWin", "BlackWin", "Draw", "Void", "Expired", "Cancelled"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export type MatchRecord = Readonly<{
  white: string;
  black: string;
  creatorSide: Side;
  state: MatchState;
  resolution: Resolution;
  stakeLux: bigint;
  whiteLux: bigint;
  blackLux: bigint;
  createdAt: bigint;
  joinDeadline: bigint;
  fundedAt: bigint;
  settlementDeadline: bigint;
  verificationAt: bigint;
  gameHash: string;
}>;

export type EscrowStatus = Readonly<{
  chainId: number;
  contractId: string;
  refereePk: string;
  joinWindowBlocks: bigint;
  settlementWindowBlocks: bigint;
  /** Review of a flagged game ends this long before the settlement deadline. */
  outageMarginBlocks: bigint;
  paused: boolean;
  totalLockedLux: bigint;
  matchCount: bigint;
  maxStakeLux: bigint;
  maxTotalLockedLux: bigint;
}>;

function objectOf(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ValueError(`${label} can't be read.`);
  return raw as Record<string, unknown>;
}

function oneOf<const T extends readonly string[]>(all: T, value: unknown, label: string): T[number] {
  const found = all.find((name) => name === value);
  if (found === undefined) throw new ValueError(`${label} is not a known value.`);
  return found;
}

function textOf(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "") throw new ValueError(`${label} is missing.`);
  return value;
}

/** `Option<MatchRecord>`: null only when the contract itself answered that there is no such match. */
export function decodeMatch(raw: unknown): MatchRecord | null {
  if (raw === null) return null;
  const m = objectOf(raw, "The match");
  return Object.freeze({
    white: textOf(m.white, "White"),
    black: textOf(m.black, "Black"),
    creatorSide: oneOf(SIDES, m.creator_side, "The creator's side"),
    state: oneOf(MATCH_STATES, m.state, "The match state"),
    resolution: oneOf(RESOLUTIONS, m.resolution, "The resolution"),
    stakeLux: toU64(m.stake_lux, "stake_lux"),
    whiteLux: toU64(m.white_lux, "white_lux"),
    blackLux: toU64(m.black_lux, "black_lux"),
    createdAt: toU64(m.created_at, "created_at"),
    joinDeadline: toU64(m.join_deadline, "join_deadline"),
    fundedAt: toU64(m.funded_at, "funded_at"),
    settlementDeadline: toU64(m.settlement_deadline, "settlement_deadline"),
    verificationAt: toU64(m.verification_at, "verification_at"),
    gameHash: hexOfBytes32(m.game_hash, "game_hash"),
  });
}

export function decodeStatus(raw: unknown): EscrowStatus {
  const s = objectOf(raw, "The contract status");
  const t = objectOf(s.timing, "The contract timing");
  if (typeof s.paused !== "boolean") throw new ValueError("paused is not a known value.");
  const outageMarginBlocks = toU64(t.outage_margin_blocks, "outage_margin_blocks");
  return Object.freeze({
    chainId: Number(toU64(s.chain_id, "chain_id")),
    contractId: normalizeContractId(textOf(s.contract_id, "contract_id")).slice(2),
    refereePk: textOf(s.referee_pk, "referee_pk"),
    joinWindowBlocks: toU64(t.join_window_blocks, "join_window_blocks"),
    settlementWindowBlocks:
      toU64(t.max_game_blocks, "max_game_blocks") +
      toU64(t.verification_hold_blocks, "verification_hold_blocks") +
      outageMarginBlocks,
    outageMarginBlocks,
    paused: s.paused,
    totalLockedLux: toU64(s.total_locked_lux, "total_locked_lux"),
    matchCount: toU64(s.match_count, "match_count"),
    maxStakeLux: toU64(s.max_stake_lux, "max_stake_lux"),
    maxTotalLockedLux: toU64(s.max_total_locked_lux, "max_total_locked_lux"),
  });
}

export const creatorOf = (m: MatchRecord): string => (m.creatorSide === "White" ? m.white : m.black);
export const opponentOf = (m: MatchRecord): string => (m.creatorSide === "White" ? m.black : m.white);

/** What the contract holds for `account` in this match. Zero for anyone who isn't a player. */
export function heldFor(m: MatchRecord, account: string): bigint {
  if (account === m.white) return m.whiteLux;
  if (account === m.black) return m.blackLux;
  return 0n;
}

/** Finished, with money that may still be waiting to be claimed. */
export const isPayable = (state: MatchState): boolean =>
  state === "Settled" || state === "Drawn" || state === "Void" || state === "Expired";

/** The first height at which the match can be expired, or null if it can't be any more. */
export function expiryHeight(m: MatchRecord): bigint | null {
  if (m.state === "Created") return m.joinDeadline;
  if (m.state === "Funded" || m.state === "Verification") return m.settlementDeadline;
  return null;
}
