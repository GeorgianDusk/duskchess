/**
 * Getting money back with nothing but a Dusk node.
 *
 * No server, account system or referee is involved. A test in `apps/web` fails if this package or the
 * recovery page ever imports server code or names another host.
 */
import { BLOCK_SECONDS, DEFAULT_GAS_LIMIT, DUSK_TESTNET_CHAIN, type ResolvedEscrowClientConfig } from "#config";
import type { FundsList } from "#pages";
import { creatorOf, expiryHeight, heldFor, isPayable, type MatchRecord } from "#records";
import { formatDusk, parseAccount, parseBytes32Hex, toU64, ValueError } from "#values";

export type RecoveryStep = "cancel" | "expire" | "claim" | "claim_for" | "wait" | "done" | "unknown_match";

export type RecoveryPlan = Readonly<{
  step: RecoveryStep;
  /** The contract function to call now, or null when there is nothing to send. */
  fnName: "cancel_match" | "expire" | "claim" | "claim_for" | null;
  /** What to do after this one is final. */
  then: "claim" | "claim_for" | null;
  /** Whose money moves, or null when it isn't about one player. */
  beneficiary: string | null;
  amountLux: bigint;
  headline: string;
  detail: string;
  blocksRemaining: bigint | null;
}>;

/** "about 5 min". Blocks decide; this only helps a person plan. */
export function aboutDuration(blocks: bigint, blockSeconds: number = BLOCK_SECONDS): string {
  const seconds = Number(blocks) * blockSeconds;
  if (seconds < 90) return `~${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `~${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `~${hours} h` : `~${hours} h ${minutes % 60} min`;
}

/**
 * The single next step for one match.
 *
 * `viewer` is the account whose money is being looked for. `signer` is the connected account, or
 * null when nothing is connected, in which case the steps assume the viewer signs.
 */
export function planRecovery(input: {
  match: MatchRecord | null;
  height: bigint;
  viewer: string | null;
  signer?: string | null;
}): RecoveryPlan {
  const { match, height, viewer } = input;
  const signer = input.signer ?? viewer;
  const plan = (
    step: RecoveryStep,
    headline: string,
    detail: string,
    rest: Partial<Pick<RecoveryPlan, "fnName" | "then" | "beneficiary" | "amountLux" | "blocksRemaining">> = {}
  ): RecoveryPlan =>
    Object.freeze({
      step,
      headline,
      detail,
      fnName: null,
      then: null,
      beneficiary: null,
      amountLux: 0n,
      blocksRemaining: null,
      ...rest,
    });

  if (!match) {
    return plan("unknown_match", "No match with this ID", "Check the match ID and try again.");
  }

  // Look for the viewer's own money first, then whoever is still owed.
  const owed = [viewer, match.white, match.black].find((a) => a !== null && heldFor(match, a) > 0n) ?? null;
  const amountLux = owed ? heldFor(match, owed) : 0n;
  const payout = owed !== null && owed === signer ? "claim" : "claim_for";
  const money = { beneficiary: owed, amountLux };

  if (isPayable(match.state) && owed) {
    return payout === "claim"
      ? plan("claim", `Claim ${formatDusk(amountLux)}`, "This match is finished. Claim sends it to your wallet.", {
          ...money,
          fnName: "claim",
        })
      : plan(
          "claim_for",
          `Send ${formatDusk(amountLux)} to its owner`,
          "This can only go to the player it belongs to.",
          { ...money, fnName: "claim_for" }
        );
  }

  const deadline = expiryHeight(match);
  if (deadline === null) {
    return plan("done", "All paid out", "Nothing left to claim from this match.");
  }

  if (match.state === "Created" && signer !== null && signer === creatorOf(match)) {
    return plan("cancel", "Nobody joined", `Cancel the match, then claim your ${formatDusk(amountLux)}.`, {
      ...money,
      fnName: "cancel_match",
      then: "claim",
    });
  }

  if (height >= deadline) {
    return plan("expire", "Refund ready", "This match ran out of time. Close it, then claim the entry.", {
      ...money,
      fnName: "expire",
      then: payout,
    });
  }

  const blocksRemaining = deadline - height;
  return plan(
    "wait",
    `Refund opens in ${aboutDuration(blocksRemaining)}`,
    match.state === "Created"
      ? "The player who opened this match can cancel it now. If nobody joins by then, anyone can close it."
      : "If there's no result by then, both players can get their entry back.",
    { ...money, blocksRemaining }
  );
}

/** Stands in for an account nobody has given yet. */
export const ADDRESS_PLACEHOLDER = "YOUR_PUBLIC_ACCOUNT";

/** A match ID and an archived public key, 32 and 200 bytes. Both compiled drivers write `claim_for` this way. */
const CLAIM_FOR_HEX = 2 * (32 + 200);

/**
 * The same step for `rusk-wallet`. One line, so it pastes into bash and PowerShell alike, and every
 * part is validated, so nothing from the chain or a form can add to the command.
 *
 * `join_match`, `cancel_match`, `expire` and `claim` take the 32 raw bytes of the match ID.
 * `claim_for` also takes the player's key, so its bytes come from the pinned driver.
 */
export function recoveryCommand(input: {
  fnName: "cancel_match" | "expire" | "claim" | "claim_for";
  contractId: string;
  matchId: string;
  address: string | null;
  /** Hex from `encodeHex`. Required for `claim_for` and ignored otherwise. */
  encodedArgs?: string | null;
  /**
   * The client this command stands in for. Pass `client.config`, so that the command uses the same network and gas limit
   * as the wallet button. Without it the command is for Dusk Testnet with the default gas limit.
   */
  config?: Pick<ResolvedEscrowClientConfig, "chain" | "gasLimit">;
  /**
   * CLI `--network` profile for `rusk-wallet`, which wins over `config.chain.walletNetwork`. `null` is stock
   * `rusk-wallet`'s unnamed mainnet default (omits `--network`).
   */
  network?: string | null;
  /** CLI `--gas-limit`, which wins over `config.gasLimit`. */
  gasLimit?: bigint;
}): string {
  const contractId = parseBytes32Hex(input.contractId, "The contract ID");
  const address = input.address === null ? ADDRESS_PLACEHOLDER : parseAccount(input.address);
  // Null is an answer here (mainnet), so only a missing value falls through.
  const network = input.network === undefined ? (input.config?.chain ?? DUSK_TESTNET_CHAIN).walletNetwork : input.network;
  if (network !== null && !/^[a-z0-9-]+$/.test(network)) {
    throw new ValueError("The network name is not valid.");
  }
  const gasLimit = toU64(input.gasLimit ?? input.config?.gasLimit ?? DEFAULT_GAS_LIMIT, "The gas limit");
  if (gasLimit === 0n) throw new ValueError("The gas limit must be more than zero.");
  let fnArgs = parseBytes32Hex(input.matchId, "The match ID");
  if (input.fnName === "claim_for") {
    const { encodedArgs } = input;
    // Cut short, it would still paste and send, and then burn its whole gas limit.
    if (encodedArgs?.length !== CLAIM_FOR_HEX || !/^[0-9a-f]+$/.test(encodedArgs) || !encodedArgs.startsWith(fnArgs)) {
      throw new ValueError("claim_for needs its arguments encoded by the driver.");
    }
    fnArgs = encodedArgs;
  }
  const networkFlag = network === null ? "" : ` --network ${network}`;
  return (
    `rusk-wallet${networkFlag} contract-call --address ${address} --contract-id ${contractId}` +
    ` --fn-name ${input.fnName} --fn-args ${fnArgs} --gas-limit ${gasLimit}`
  );
}

/** Records older than this aren't acted on, even if no read has failed. */
export const MAX_RECORD_AGE_BLOCKS = 6n;

/**
 * Why records on screen may no longer match the chain, or null while they can be acted on. A copied
 * command gets no check before it is sent, so an old record must not produce one. Without a height nobody
 * can say how old they are, and records from a later block than the chain's belong to another view of it.
 */
export function staleRecords(input: { readAt: bigint; height: bigint | null; error: string | null }): string | null {
  const { readAt, height, error } = input;
  if (error !== null) return error;
  if (height === null) return `These records were read at block ${readAt}, and the chain's height isn't known yet.`;
  return height < readAt || height - readAt > MAX_RECORD_AGE_BLOCKS
    ? `These records were read at block ${readAt}, and the chain is at block ${height}.`
    : null;
}

export type RecoverableMatch = Readonly<{ matchId: string; match: MatchRecord | null; error: string | null }>;

export type RecoverableMatches = Readonly<{
  matches: readonly RecoverableMatch[];
  /** The contract may hold more matches than are listed here. */
  truncated: boolean;
  /** Pass it as `after` to look at the matches behind these. Null if there are none, or if the list can't be continued. */
  nextCursor: string | null;
}>;

/** Reads each match ID in bounded parallel batches. One unreadable match doesn't hide the others. */
export async function readRecoverableMatches(
  escrow: { readMatch(matchId: string): Promise<MatchRecord | null> },
  ids: readonly string[]
): Promise<RecoverableMatch[]> {
  const found: RecoverableMatch[] = [];
  const BATCH = 6;
  for (let i = 0; i < ids.length; i += BATCH) {
    found.push(
      ...(await Promise.all(
        ids.slice(i, i + BATCH).map(async (matchId): Promise<RecoverableMatch> => {
          try {
            return { matchId, match: await escrow.readMatch(matchId), error: null };
          } catch (error) {
            return { matchId, match: null, error: error instanceof Error ? error.message : "Couldn't read this match." };
          }
        })
      ))
    );
  }
  return found;
}

/** Every match holding this account's money, or those behind `after`. One unreadable match doesn't hide the others. */
export async function loadRecoverable(
  escrow: {
    matchesWithFunds(account: string, after?: string): Promise<FundsList>;
    readMatch(matchId: string): Promise<MatchRecord | null>;
  },
  account: string,
  after?: string
): Promise<RecoverableMatches> {
  const { ids, truncated, nextCursor } = await escrow.matchesWithFunds(account, after);
  const matches = await readRecoverableMatches(escrow, ids);
  return { matches, truncated, nextCursor };
}
