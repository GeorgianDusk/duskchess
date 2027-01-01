/**
 * What this browser checks by itself before anyone signs (§3.4). The server proposes a match. Its contract,
 * its ID, its players and its stake all have to agree with facts the server doesn't control.
 */
import {
  creatorOf,
  deriveMatchId,
  opponentOf,
  parseAccount,
  type ContractEntry,
  type EscrowAction,
  type EscrowClient,
  type Side,
} from "@duskchess/escrow-client";
import type { MatchView } from "@duskchess/protocol";

export type Deposit =
  /** `agreed` is false when this tab doesn't know what the person said yes to, so nothing here compared the entry with it. */
  | Readonly<{ ok: true; action: EscrowAction; agreed: boolean }>
  /** `waits` is true when nothing is wrong and the next look at the chain may already allow it. */
  | Readonly<{ ok: false; why: string; waits: boolean }>;

export const sideOf = (color: "white" | "black"): Side => (color === "white" ? "White" : "Black");

const no = (why: string): Deposit => ({ ok: false, why, waits: false });
const wait = (why: string): Deposit => ({ ok: false, why, waits: true });

/** The page can't tell what this match is. */
const UNVERIFIED = "We couldn’t verify this match. Don’t deposit. Reload the page.";
/** The server says one thing, and the players, the contract or the chain say another. */
const MISMATCH = "The match details don’t add up. Don’t deposit.";

export async function planDeposit(input: {
  entry: ContractEntry | null;
  view: MatchView;
  /** The connected account, which would pay. */
  account: string;
  /** The stake this person said yes to, or null if this browser no longer knows. */
  agreedLux: string | null;
  client: Pick<EscrowClient, "readMatch">;
}): Promise<Deposit> {
  const { entry, view, account, agreedLux, client } = input;
  const { escrow } = view;
  if (!entry) return no(UNVERIFIED);
  if (!escrow) return wait("The match details are still loading. Wait a moment.");
  if (escrow.contractId !== entry.contractId) return no(UNVERIFIED);
  if (agreedLux !== null && agreedLux !== escrow.stakeLux) return no("The entry isn’t the one you agreed to.");

  const creates = escrow.creator === view.you;
  let opponent: string;
  let derived: string;
  try {
    opponent = parseAccount(escrow.opponentAccount, "The opponent");
    derived = await deriveMatchId(entry.contractId, creates ? account : opponent, escrow.salt);
  } catch {
    return no(MISMATCH);
  }
  if (opponent === account || derived !== escrow.escrowMatchId) return no(MISMATCH);

  const stakeLux = BigInt(escrow.stakeLux);
  const creatorSide = sideOf(escrow.creator);
  const agreed = agreedLux !== null;
  if (creates) {
    return { ok: true, agreed, action: { fn: "create_match", matchId: derived, salt: escrow.salt, opponent, creatorSide, stakeLux } };
  }
  // The first deposit is on chain already, so its terms can be read instead of believed.
  let match: Awaited<ReturnType<EscrowClient["readMatch"]>>;
  try {
    match = await client.readMatch(derived);
  } catch {
    return no(UNVERIFIED);
  }
  if (!match) return wait("Your opponent’s deposit is still confirming. Wait a moment.");
  if (creatorOf(match) !== opponent || opponentOf(match) !== account || match.creatorSide !== creatorSide || match.stakeLux !== stakeLux) {
    return no(MISMATCH);
  }
  return { ok: true, agreed, action: { fn: "join_match", matchId: derived, stakeLux } };
}

// ---------------------------------------------------------------- what this person said yes to

const key = (matchId: string): string => `duskchess.agreed.${matchId}`;
/** Stakes agreed to at a table, before there is a match to tie them to. */
const PENDING = "duskchess.agreed.pending";
/** Tables live for ten minutes, so an older yes belongs to nothing any more. */
const PENDING_MS = 15 * 60_000;
type Pending = Readonly<{ id: string; stakeLux: string; at: number }>;

function pending(): Pending[] {
  try {
    const all = JSON.parse(sessionStorage.getItem(PENDING) ?? "[]") as Pending[];
    return all.filter((each) => typeof each.stakeLux === "string" && Date.now() - each.at < PENDING_MS);
  } catch {
    return [];
  }
}
function setPending(all: readonly Pending[]): void {
  try {
    sessionStorage.setItem(PENDING, JSON.stringify(all));
  } catch {
    // Then the stake is still shown on the button and in the wallet.
  }
}

/** Takes one yes to this stake back, for example because the table was closed again. */
export function forgetStake(stakeLux: string): void {
  const all = pending();
  const at = all.findLastIndex((each) => each.stakeLux === stakeLux);
  if (at >= 0) setPending(all.toSpliced(at, 1));
}

/**
 * Opens or joins a table for a stake. A private game goes straight to the deposits, so this click is the yes.
 * It is noted first, because the match may arrive before the answer does.
 */
export async function agreeTo<T>(stakeLux: string, work: () => Promise<T>): Promise<T> {
  if (stakeLux === "0") return work();
  const id = crypto.randomUUID();
  setPending([...pending(), { id, stakeLux, at: Date.now() }]);
  try {
    return await work();
  } catch (error) {
    setPending(pending().filter((each) => each.id !== id));
    throw error;
  }
}

/** Remembered for this tab, so a reload still knows what they agreed to. */
export function rememberAgreement(matchId: string, stakeLux: string): void {
  try {
    sessionStorage.setItem(key(matchId), stakeLux);
  } catch {
    // Then the stake is still shown on the button and in the wallet.
  }
  forgetStake(stakeLux);
}

export function agreedStake(matchId: string): string | null {
  try {
    return sessionStorage.getItem(key(matchId));
  } catch {
    return null;
  }
}

/**
 * The stake this person agreed to for a match. A match from a private table has had no ready-check, so it takes
 * over the yes from the table: the one for its own stake, or else the latest, which `planDeposit` then refuses.
 */
export function agreedFor(view: Pick<MatchView, "matchId" | "escrow">): string | null {
  const known = agreedStake(view.matchId);
  if (known !== null || !view.escrow) return known;
  const { stakeLux } = view.escrow;
  const all = pending();
  const yes = all.find((each) => each.stakeLux === stakeLux) ?? all.at(-1);
  if (!yes) return null;
  rememberAgreement(view.matchId, yes.stakeLux);
  return yes.stakeLux;
}
