/**
 * What each escrow call sends, and whether it would succeed right now.
 *
 * A failed call burns its whole gas limit, so `evaluateAction` runs before every signature and
 * decides which buttons exist. It never replaces the contract's own checks.
 */
import { validatePolicyOverrides, type ValidatedPolicy } from "#config";
import {
  creatorOf,
  expiryHeight,
  heldFor,
  isPayable,
  opponentOf,
  type EscrowStatus,
  type MatchRecord,
  type Outcome,
  type Side,
} from "#records";
import { bytes32, formatDusk, parseAccount, parseBytes32Hex, parseSignature, U64_MAX, validateStakeLux } from "#values";

export type EscrowAction =
  | Readonly<{ fn: "create_match"; matchId: string; salt: string; opponent: string; creatorSide: Side; stakeLux: bigint }>
  /** `stakeLux` is the stake the person saw. The chain must still agree when they sign. */
  | Readonly<{ fn: "join_match"; matchId: string; stakeLux: bigint }>
  | Readonly<{ fn: "cancel_match" | "expire" | "claim"; matchId: string }>
  | Readonly<{ fn: "begin_verification"; matchId: string; gameHash: string; signature: string }>
  | Readonly<{ fn: "settle"; matchId: string; outcome: Outcome; gameHash: string; signature: string }>
  | Readonly<{ fn: "claim_for"; matchId: string; player: string }>
  | Readonly<{ fn: "set_paused"; paused: boolean }>;

export type EscrowFn = EscrowAction["fn"];

export const matchIdOf = (action: EscrowAction): string | null => (action.fn === "set_paused" ? null : action.matchId);

/**
 * The same action with every ID and hash as 64 lowercase hex characters without 0x, which is how the contract's answers
 * are decoded. Throws if one of them isn't 32 bytes of hex.
 */
export function canonicalAction(action: EscrowAction): EscrowAction {
  if (action.fn === "set_paused") return action;
  const matchId = parseBytes32Hex(action.matchId, "The match ID");
  switch (action.fn) {
    case "create_match":
      return { ...action, matchId, salt: parseBytes32Hex(action.salt, "The salt") };
    case "begin_verification":
    case "settle":
      return { ...action, matchId, gameHash: parseBytes32Hex(action.gameHash, "The game hash") };
    default:
      return { ...action, matchId };
  }
}

/** Only these two attach money. Everything else sends no deposit at all. */
export const depositOf = (action: EscrowAction): bigint | null =>
  action.fn === "create_match" || action.fn === "join_match" ? validateStakeLux(action.stakeLux) : null;

/** The JSON-ready argument for the driver. Every `[u8; 32]` becomes a plain array of numbers. */
export function argsOf(given: EscrowAction): unknown {
  const action = canonicalAction(given);
  switch (action.fn) {
    case "create_match":
      return {
        salt: bytes32(action.salt),
        opponent: parseAccount(action.opponent, "The opponent"),
        creator_side: action.creatorSide,
        stake_lux: validateStakeLux(action.stakeLux),
      };
    case "join_match":
    case "cancel_match":
    case "expire":
    case "claim":
      return bytes32(action.matchId);
    case "begin_verification":
      return {
        match_id: bytes32(action.matchId),
        game_hash: bytes32(action.gameHash),
        signature: parseSignature(action.signature),
      };
    case "settle":
      return {
        match_id: bytes32(action.matchId),
        outcome: action.outcome,
        game_hash: bytes32(action.gameHash),
        signature: parseSignature(action.signature),
      };
    case "claim_for":
      return [bytes32(action.matchId), parseAccount(action.player, "The player")];
    case "set_paused":
      return action.paused;
  }
}

export type ActionContext = Readonly<{
  /** Null when the contract answered that there is no such match. */
  match: MatchRecord | null;
  status: EscrowStatus;
  /** The chain tip. A transaction sent now lands in a later block. */
  height: bigint;
  account: string;
  /** Left out when it couldn't be read. The wallet checks it again. */
  balanceLux?: bigint | undefined;
  /**
   * The limits of the client that will send this. Pass `client.config`, so that this answer and `submit` agree. Without
   * it the package defaults apply.
   */
  config?: ValidatedPolicy | undefined;
  /** Single fee/deadline overrides. Each one wins over `config`. */
  gasLimit?: bigint | undefined;
  gasPrice?: bigint | undefined;
  deadlineSafetyBufferBlocks?: bigint | undefined;
}>;

export type Verdict = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;

const OK: Verdict = Object.freeze({ ok: true });
const no = (reason: string): Verdict => ({ ok: false, reason });

export const blocksLeft = (deadline: bigint, height: bigint): bigint => (deadline > height ? deadline - height : 0n);

const plural = (n: bigint): string => `${n} block${n === 1n ? "" : "s"}`;

/** Null while there is time. Otherwise why the door is shut, or too close to shutting. */
function tooLate(deadline: bigint, height: bigint, what: string, safetyBuffer: bigint): string | null {
  const effectiveBuffer = safetyBuffer < 1n ? 1n : safetyBuffer;
  const left = blocksLeft(deadline, height);
  if (left === 0n) return `${what} closed at block ${deadline}.`;
  if (left <= effectiveBuffer) {
    return `${what} closes in ${plural(left)}. If you send now, you could miss the deadline and still pay the network fee.`;
  }
  return null;
}

function fundingRoom(action: Extract<EscrowAction, { stakeLux: bigint }>, status: EscrowStatus): Verdict {
  const { stakeLux } = action;
  if (stakeLux <= 0n) return no("The entry must be more than zero.");
  if (status.maxStakeLux > 0n && stakeLux > status.maxStakeLux) {
    return no(`The entry can be at most ${formatDusk(status.maxStakeLux)}.`);
  }
  const pot = 2n * stakeLux;
  if (pot > U64_MAX) return no("The prize is too large. Choose a smaller entry.");
  // Creation checks room for both seats. At join the first deposit is already locked.
  const projected = status.totalLockedLux + (action.fn === "create_match" ? pot : stakeLux);
  if (status.maxTotalLockedLux > 0n && projected > status.maxTotalLockedLux) {
    return no(`This entry would exceed the limit. The contract already holds ${formatDusk(status.totalLockedLux)} of its ${formatDusk(status.maxTotalLockedLux)} cap.`);
  }
  return projected > U64_MAX ? no("The contract cannot hold this much DUSK.") : OK;
}

function rules(
  action: EscrowAction,
  { match, status, height, account }: ActionContext,
  policy: ValidatedPolicy
): Verdict {
  const safetyBuffer = policy.deadlineSafetyBufferBlocks;
  if (action.fn === "set_paused") {
    return status.paused === action.paused ? no(`New funding is already ${action.paused ? "paused" : "open"}.`) : OK;
  }
  if (action.fn === "create_match") {
    if (match) return no("This match already exists on chain. Open it instead of creating it again.");
    if (status.paused) return no("New matches are paused.");
    if (action.opponent === account) return no("You can't play against your own account.");
    return fundingRoom(action, status);
  }

  if (!match) return no("The contract has no match with this ID.");
  const live = match.state === "Funded" || match.state === "Verification";

  switch (action.fn) {
    case "join_match": {
      if (match.state !== "Created") return no("This match is no longer waiting for an opponent.");
      if (account !== opponentOf(match)) return no("Only the opponent named in this match can join it.");
      if (status.paused) return no("New funding is paused.");
      if (match.stakeLux !== action.stakeLux) return no("The entry on chain differs from the one you were shown.");
      const late = tooLate(match.joinDeadline, height, "Joining", safetyBuffer);
      if (late) return no(late);
      return fundingRoom(action, status);
    }
    case "cancel_match":
      if (match.state !== "Created") return no("Only a match nobody has joined can be cancelled.");
      return account === creatorOf(match) ? OK : no("Only the player who created this match can cancel it.");
    case "begin_verification": {
      if (match.state !== "Funded") return no("Verification can only start from a funded match.");
      const late = tooLate(match.settlementDeadline, height, "Settlement", safetyBuffer);
      return late ? no(late) : OK;
    }
    case "settle": {
      if (!live) return no("Only a funded match can be settled.");
      if (match.state === "Verification" && match.gameHash !== action.gameHash) {
        return no("The game hash differs from the one committed on chain.");
      }
      const late = tooLate(match.settlementDeadline, height, "Settlement", safetyBuffer);
      return late ? no(late) : OK;
    }
    case "expire": {
      const deadline = expiryHeight(match);
      if (deadline === null) return no("This match is already finished.");
      return height >= deadline ? OK : no(`You can close this match in ${plural(deadline - height)}, at block ${deadline}.`);
    }
    case "claim":
    case "claim_for": {
      const player = action.fn === "claim_for" ? action.player : account;
      if (player !== match.white && player !== match.black) return no("That account isn't a player in this match.");
      if (match.state === "Claimed") return no("Everything in this match has been paid out.");
      if (!isPayable(match.state)) return no("This match isn't finished yet.");
      return heldFor(match, player) > 0n ? OK : no("Nothing is left to claim for that player.");
    }
  }
}

/** Would this call succeed if it were sent now? */
export function evaluateAction(given: EscrowAction, context: ActionContext): Verdict {
  let action: EscrowAction;
  let policy: ValidatedPolicy;
  try {
    action = canonicalAction(given);
    const { config } = context;
    policy = validatePolicyOverrides({
      gasLimit: context.gasLimit ?? config?.gasLimit,
      gasPrice: context.gasPrice ?? config?.gasPrice,
      deadlineSafetyBufferBlocks: context.deadlineSafetyBufferBlocks ?? config?.deadlineSafetyBufferBlocks,
    });
  } catch (error) {
    return no(error instanceof Error ? error.message : "This action can't be read.");
  }
  const verdict = rules(action, context, policy);
  if (!verdict.ok || context.balanceLux === undefined) return verdict;
  const needed = (depositOf(action) ?? 0n) + policy.gasLimit * policy.gasPrice;
  return context.balanceLux >= needed
    ? OK
    : no(`This needs up to ${formatDusk(needed)}, including the network fee. Your public balance is ${formatDusk(context.balanceLux)}.`);
}

/**
 * Whether the chain already shows this action's result, whoever sent it. Used after an unknown
 * outcome, and after a lost race. Reads run at the tip, so this isn't proof of finality.
 */
export function effectVisible(
  given: EscrowAction,
  account: string,
  match: MatchRecord | null,
  status: EscrowStatus | null
): boolean {
  const action = canonicalAction(given);
  if (action.fn === "set_paused") return status?.paused === action.paused;
  if (!match) return false;
  switch (action.fn) {
    case "create_match":
      return (
        creatorOf(match) === account &&
        opponentOf(match) === action.opponent &&
        match.creatorSide === action.creatorSide &&
        match.stakeLux === action.stakeLux
      );
    case "join_match":
      return match.fundedAt > 0n && match.stakeLux === action.stakeLux;
    case "cancel_match":
      return match.resolution === "Cancelled";
    case "expire":
      return match.resolution === "Expired";
    case "begin_verification":
      // `verification_at` stays set after a later settle or expiry, so a quick follow-up doesn't hide this.
      return (match.state === "Verification" || match.verificationAt > 0n) && match.gameHash === action.gameHash;
    case "settle":
      return match.resolution === action.outcome && match.gameHash === action.gameHash;
    case "claim":
    case "claim_for": {
      const player = action.fn === "claim_for" ? action.player : account;
      if (player !== match.white && player !== match.black) return false;
      return match.state === "Claimed" || (isPayable(match.state) && heldFor(match, player) === 0n);
    }
  }
}

const PANICS: readonly (readonly [code: string, meaning: string])[] = [
  ["DepositRejected", "The transfer contract refused the deposit."],
  ["PayoutRejected", "The transfer contract refused the payout."],
  ["StakeOutOfRange", "The entry is outside the allowed range."],
  ["ContractCapExceeded", "This deposit would exceed the contract limit."],
  ["TvlCap", "This entry would exceed the contract limit."],
  ["SelfMatch", "A player can't play against their own account."],
  ["NotOpponent", "This account isn't the named opponent."],
  ["NotCreator", "This account didn't create the match."],
  ["NotPlayer", "That account isn't a player in this match."],
  ["NotOwner", "Only the account that deployed the contract can do this."],
  ["MatchExists", "A match with this ID already exists."],
  ["UnknownMatch", "The contract has no match with this ID."],
  ["WrongState", "The match had already moved on."],
  ["JoinClosed", "The time to join had run out."],
  ["SettlementClosed", "The time to settle had run out."],
  ["NotExpired", "The deadline hadn't been reached."],
  ["BadAttestation", "The referee signature doesn't match this match, outcome and game hash."],
  ["GameHashMismatch", "The game hash differs from the committed one."],
  ["NotClaimable", "The match isn't in a state that pays out."],
  ["NothingToClaim", "Nothing is left to claim for that player."],
  ["DirectCallOnly", "The contract only accepts calls sent directly by an account."],
  ["PublicAccountOnly", "Use a public Dusk address."],
  ["Paused", "New funding is paused."],
];

/** The escrow's own error code inside a node error, which may wrap it in other text. */
export function panicCode(error: string): { code: string; meaning: string } | null {
  const found = PANICS.find(([code]) => error.includes(code));
  return found ? { code: found[0], meaning: found[1] } : null;
}

/** Failures that usually mean someone else sent the same action first. Read the match again before judging. */
export const mayBeLostRace = (error: string): boolean =>
  ["WrongState", "NotClaimable", "NothingToClaim"].includes(panicCode(error)?.code ?? "");
