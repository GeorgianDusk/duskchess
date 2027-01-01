/**
 * The money side of a staked game (§3.4): the deposits, the payout, and the way out of each step that doesn't need
 * the server. Players read about entries and prizes here. The technical side is in "Match details" and "Verified".
 */
import {
  aboutDuration,
  blocksLeft,
  evaluateAction,
  findJoinTx,
  heldFor,
  isPayable,
  planRecovery,
  type ContractEntry,
  type EscrowAction,
  type EscrowStatus,
  type FundingVerdict,
  type MatchRecord,
  type TxState,
} from "@duskchess/escrow-client";
import type { EscrowView, MatchEnd, MatchView } from "@duskchess/protocol";
import { useRef, useState, type ReactNode } from "react";
import { other } from "../board/position";
import { useBlocks, useChain } from "../chain/context";
import { WalletButton } from "../components/Frame";
import { Steps } from "../components/Steps";
import { Badge, Long, Notice } from "../components/ui";
import { outcomeOf } from "../game/outcome";
import { useAction } from "../lib/action";
import { duskText, potText, stakeText } from "../lib/format";
import { useLive } from "../lib/hooks";
import { useConnection, useServer } from "../server/context";
import { depositFn, useDepositStage, type DepositFn, type DepositStage } from "./deposit";
import { agreedFor, planDeposit } from "./terms";

type Staked = MatchView & { escrow: EscrowView };

/** What the wallet did, told to the server once. It is only a hint, and the chain decides. */
function useDeposit(view: Staked, entry: ContractEntry): { start(): void; busy: boolean; error: string | null } {
  const { account, clientFor, send, locked } = useChain();
  const connection = useConnection();
  const action = useAction();
  const [refused, setRefused] = useState<string | null>(null);
  const reported = useRef(false);

  const report = (fn: DepositFn, state: TxState): void => {
    if (reported.current || state.phase === "signing") return;
    reported.current = true;
    const submission = state.phase === "not_sent" ? "not_sent" : state.phase === "unknown" ? "unknown" : "sent";
    const txHash = "hash" in state ? state.hash : null;
    void connection.request("match.escrow_tx", { matchId: view.matchId, fn, submission, txHash }).catch(() => {});
  };

  return {
    busy: action.busy || locked,
    error: refused ?? action.error,
    start: () =>
      action.run(async () => {
        setRefused(null);
        if (!account) return;
        // Checked again at the click, because this is the moment that counts.
        const plan = await planDeposit({ entry, view, account, agreedLux: agreedFor(view), client: clientFor(entry) });
        if (!plan.ok) return setRefused(plan.why);
        reported.current = false;
        send(entry, plan.action, (state) => report(plan.action.fn as DepositFn, state));
      }),
  };
}

function DepositStep({ view, entry, asking }: { view: Staked; entry: ContractEntry; asking: boolean }) {
  const { account, clientFor, tip, revision } = useChain();
  const { session } = useServer();
  const deposit = useDeposit(view, entry);
  const signedIn = account !== null && session?.account === account;
  const plan = useLive(
    signedIn ? () => planDeposit({ entry, view, account, agreedLux: agreedFor(view), client: clientFor(entry) }) : null,
    `${view.matchId}:${view.escrow.state}:${view.escrow.escrowMatchId}:${account}`,
    String(revision),
    tip.height
  );
  if (!signedIn) {
    return (
      <Notice tone="warning" title="Connect the account you signed in with">
        {session?.account ? <Long value={session.account} /> : null}
        <WalletButton />
      </Notice>
    );
  }
  if (plan.data?.ok === false) {
    return plan.data.waits ? (
      <Notice tone="neutral" title="Waiting for opponent’s deposit">
        <p>{plan.data.why}</p>
      </Notice>
    ) : (
      <Notice tone="danger" title="Don’t deposit into this match">
        <p>{plan.data.why}</p>
        <p>Your wallet wasn’t asked for anything.</p>
      </Notice>
    );
  }
  return (
    <div className="stack">
      <button type="button" className="primary wide" disabled={!plan.data || deposit.busy} onClick={deposit.start}>
        {asking ? "Check your wallet…" : `Deposit ${stakeText(view.escrow.stakeLux)}`}
      </button>
      <p className="hint">{plan.data ? checkedText(plan.data.agreed, view.escrow.stakeLux) : "Checking the match…"}</p>
      {deposit.error ? (
        <p className="error-text" role="alert">
          {deposit.error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What this browser has really checked. In a new tab or another browser it doesn't know which entry was agreed to, so it
 * can't vouch for that one, and says so instead.
 */
const checkedText = (agreed: boolean, stakeLux: string): string =>
  agreed
    ? "Players, entry and match checked by your browser."
    : `Players and match checked by your browser. Make sure that ${stakeText(stakeLux)} is the entry you agreed to.`;

/** `checkFunding` run in this browser, so "both deposits are in" isn't only the server's word. */
function useFundingProof(view: Staked, entry: ContractEntry | null): FundingVerdict | null {
  const { account, clientFor, tip, tx } = useChain();
  const [proof, setProof] = useState<Extract<FundingVerdict, { status: "funded" }> | null>(null);
  const { escrow, phase } = view;
  const wanted = entry !== null && account !== null && proof === null && (phase === "FUNDING" || phase === "LIVE");
  useBlocks(wanted);
  const state = tx?.state;
  const ownJoin = state?.action.fn === "join_match" && state.action.matchId === escrow.escrowMatchId && "hash" in state ? state.hash : null;
  const check = useLive(
    wanted
      ? async (): Promise<FundingVerdict | null> => {
          const client = clientFor(entry);
          const match = await client.readMatch(escrow.escrowMatchId);
          if (!match || match.fundedAt === 0n || match.state !== "Funded") return null;
          const joinTxHash = ownJoin ?? (await findJoinTx(client.node, entry.contractId, escrow.escrowMatchId, match.fundedAt));
          if (!joinTxHash) return { status: "pending", why: "not in a block yet" };
          const [white, black] = view.you === "white" ? [account, escrow.opponentAccount] : [escrow.opponentAccount, account];
          const verdict = await client.verifyFunding({
            joinTxHash,
            matchId: escrow.escrowMatchId,
            white,
            black,
            stakeLux: BigInt(escrow.stakeLux),
          });
          if (verdict.status === "funded") setProof(verdict);
          return verdict;
        }
      : null,
    `${escrow.escrowMatchId}:${account}`,
    ownJoin ?? "",
    tip.height
  );
  return proof ?? check.data;
}

/** The one call that would move this match on right now, whoever sends it. Null while there is nothing to do. */
export function selfService(input: {
  view: Staked;
  match: MatchRecord;
  account: string;
  height: bigint;
}): Readonly<{ action: EscrowAction; label: string; why: string; signed: boolean }> | null {
  const { view, match, account, height } = input;
  const matchId = view.escrow.escrowMatchId;
  if (isPayable(match.state) && heldFor(match, account) > 0n) {
    return {
      action: { fn: "claim", matchId },
      label: `Claim ${duskText(heldFor(match, account))}`,
      why: "This is ready for you. Claiming sends it to your own wallet.",
      signed: false,
    };
  }
  const recovery = planRecovery({ match, height, viewer: account, signer: account });
  if (recovery.fnName === "expire") {
    return { action: { fn: "expire", matchId }, label: "Close match", why: "This match ran out of time. Close it, and both players get their own entry back.", signed: false };
  }
  if (recovery.fnName === "cancel_match" && view.phase === "ABORTED") {
    return { action: { fn: "cancel_match", matchId }, label: "Cancel & refund", why: "The game never started, so your entry comes back to you.", signed: false };
  }
  const { settlement } = view.escrow;
  // Only a result for the game that this browser saw. The contract checks the signature itself.
  if (!settlement || settlement.gameHash !== view.end?.gameHash) return null;
  const { gameHash, outcome, verifySignature, settleSignature } = settlement;
  const live = match.state === "Funded" || match.state === "Verification";
  if (live && settleSignature && outcome) {
    const board = (["WhiteWin", "BlackWin", "Draw", "Void"] as const)[view.end.result - 1];
    if (outcome !== board && outcome !== "Void") return null;
    return {
      action: { fn: "settle", matchId, outcome, gameHash, signature: settleSignature },
      label: "Submit it yourself",
      why: "The result is confirmed. You can send it from your own wallet instead of waiting.",
      signed: true,
    };
  }
  if (match.state === "Funded" && verifySignature) {
    return {
      action: { fn: "begin_verification", matchId, gameHash, signature: verifySignature },
      label: "Submit it yourself",
      why: "Your game is ready to be checked. You can send it from your own wallet instead of waiting.",
      signed: true,
    };
  }
  return null;
}

function SelfService({ view, entry, match, status }: { view: Staked; entry: ContractEntry; match: MatchRecord; status: EscrowStatus | null }) {
  const { account, send, locked, tip } = useChain();
  if (!account || tip.height === null) return null;
  const offer = selfService({ view, match, account, height: tip.height });
  const deadline = match.state === "Funded" || match.state === "Verification" ? match.settlementDeadline : null;
  if (!offer && deadline === null) return null;
  const verdict = offer && status ? evaluateAction(offer.action, { match, status, height: tip.height, account }) : null;
  const refundNote =
    deadline !== null && deadline > tip.height ? (
      <p className="hint">If anything gets stuck, both entries can be taken back in {aboutDuration(blocksLeft(deadline, tip.height))}.</p>
    ) : null;
  const body = (
    <div className="stack">
      {offer ? (
        <>
          <p>{offer.why}</p>
          <button type="button" className={offer.signed ? "" : "primary"} disabled={locked || !verdict?.ok} onClick={() => send(entry, offer.action)}>
            {offer.label}
          </button>
          {verdict && !verdict.ok ? <p className="hint">{verdict.reason}</p> : null}
        </>
      ) : null}
      {refundNote}
    </div>
  );
  // While the payout runs by itself, a second button beside it only raises the question of which one to press.
  const step = view.escrow.settlement?.step;
  const runsByItself = view.phase === "ENDED" && step !== undefined && step !== "EXPIRED" && step !== "DONE" && offer?.action.fn !== "expire";
  if (offer && !runsByItself) return body;
  return (
    <details className="fallback">
      <summary>{offer ? "Taking too long? Submit from your wallet" : "Taking too long?"}</summary>
      {body}
    </details>
  );
}

const FUNDING_LINES: Readonly<Record<Exclude<DepositStage, "unclear">, string>> = {
  wallet: "Approve the deposit in your wallet.",
  sent: "Deposit sent — confirming (about 30 seconds).",
  included: "Deposit received — confirming…",
  confirmed: "Deposit confirmed — waiting for opponent…",
};
const STARTING = "Both deposits confirmed — starting game…";

/** One line for where the deposits are, and whether it is a wait. `at` is the step it belongs to. */
export function fundingLine(view: Staked, stage: DepositStage | null, match: MatchRecord | null): Readonly<{ text: string; waits: boolean; at: number }> {
  const { escrow, you } = view;
  const rival = view[other(you)];
  const waiting = (text: string, at: number) => ({ text, waits: true, at });
  if (escrow.state === "FUNDED") return waiting(STARTING, 2);
  const first = escrow.creator === you;
  const own = stage === null || stage === "unclear" ? null : FUNDING_LINES[stage];
  if (escrow.state === "AWAITING_JOIN") {
    if (first) return waiting(match && match.fundedAt > 0n ? "Both deposits are in — confirming…" : FUNDING_LINES.confirmed, 1);
    if (stage === "confirmed") return waiting(STARTING, 2);
    return { text: own ?? `${rival}’s deposit is in. Now it’s your turn.`, waits: stage === "sent" || stage === "included", at: 1 };
  }
  if (!first) return waiting(`${rival} deposits first. You’re next.`, 0);
  if (stage === "confirmed") return waiting(FUNDING_LINES.confirmed, 1);
  return { text: own ?? `You go first. ${rival} deposits right after you.`, waits: stage === "sent" || stage === "included", at: 0 };
}

const Waiting = ({ on, children }: { on: boolean; children: ReactNode }) => (
  <p className={on ? "progress-line waits" : "progress-line"} aria-live="polite">
    {children}
  </p>
);

function Funding({ view, entry, match }: { view: Staked; entry: ContractEntry; match: MatchRecord | null }) {
  const { explorerUrl } = useChain();
  const { stage, hash } = useDepositStage(view, entry, match);
  const { escrow } = view;
  const first = depositFn(view) === "create_match";
  const myTurn = escrow.state === (first ? "AWAITING_CREATE" : "AWAITING_JOIN");
  const paid = stage === "sent" || stage === "included" || stage === "confirmed";
  const line = fundingLine(view, stage, match);
  return (
    <>
      <Steps label="Deposits" steps={first ? ["Your deposit", "Opponent deposit", "Play"] : ["Opponent deposit", "Your deposit", "Play"]} at={line.at} />
      <Waiting on={line.waits}>{line.text}</Waiting>
      {!myTurn || paid || stage === "unclear" ? null : entry.active ? (
        <DepositStep view={view} entry={entry} asking={stage === "wallet"} />
      ) : (
        <Notice tone="danger" title="Don’t deposit into this match">
          <p>We couldn’t verify this match. Don’t deposit. Reload the page.</p>
        </Notice>
      )}
      {paid && hash && explorerUrl ? (
        <a className="hint" href={explorerUrl(hash)} target="_blank" rel="noreferrer">
          View your deposit
        </a>
      ) : null}
    </>
  );
}

/** Blocks after which the check has clearly gone to a person. The automatic one takes one to two minutes. */
const LONG_CHECK_BLOCKS = 24n;

function payoutLine(view: Staked & { end: MatchEnd }, match: MatchRecord | null, height: bigint | null): Readonly<{ text: string; at: number }> {
  const { winner } = outcomeOf(view);
  switch (view.escrow.settlement?.step) {
    case "SIGN_SETTLE":
    case "SUBMIT_SETTLE":
      return { text: "Confirming result", at: 1 };
    case "PAYOUT":
      return { text: winner ? `Sending ${potText(view.escrow.stakeLux)} to ${view[winner]}` : "Returning both entries", at: 2 };
    case "DONE":
      return { text: winner ? `${potText(view.escrow.stakeLux)} sent to ${view[winner]}` : "Both entries returned", at: 3 };
    default: {
      const long = match?.state === "Verification" && height !== null && height - match.verificationAt > LONG_CHECK_BLOCKS;
      return { text: long ? "Still checking. Some games get a closer look, which can take a few hours." : "Checking game (~1 min)", at: 0 };
    }
  }
}

function Payout({ view, match }: { view: Staked & { end: MatchEnd }; match: MatchRecord | null }) {
  const { tip } = useChain();
  const { settlement } = view.escrow;
  if (settlement?.step === "EXPIRED") {
    return <p aria-live="polite">The payout ran out of time, so both players get their own entry back.</p>;
  }
  const { text, at } = payoutLine(view, match, tip.height);
  return (
    <>
      <Steps label="Payout" steps={["Fair-play check", "Result", "Paid out"]} at={at} />
      <Waiting on={at < 3}>{text}</Waiting>
      {view.end.result !== 4 && settlement?.outcome === "Void" ? (
        <p className="hint">This game was voided after review.</p>
      ) : null}
    </>
  );
}

const hasEnd = (view: Staked): view is Staked & { end: MatchEnd } => view.end !== null;

/** Names, contracts and IDs, for anyone who wants to look the match up. */
export function MatchFacts({ escrow, children }: { escrow: EscrowView; children?: ReactNode }) {
  const facts = { "Match ID": escrow.escrowMatchId, Contract: escrow.contractId, Opponent: escrow.opponentAccount };
  return (
    <dl className="facts">
      {children}
      {Object.entries(facts).map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            <Long value={value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function StakedPanel({ view }: { view: Staked }) {
  const { registry, clientFor, tip, revision } = useChain();
  const entry = registry.contracts.find((c) => c.contractId === view.escrow.contractId) ?? null;
  const { escrow, phase } = view;
  // The chain matters while money moves. During the game itself, and once all is paid, nothing changes there.
  const watching = phase !== "LIVE" && escrow.settlement?.step !== "DONE";
  useBlocks(watching);
  const chainMatch = useLive(
    entry && watching
      ? async () => {
          const client = clientFor(entry);
          const [match, status] = await Promise.all([client.readMatch(escrow.escrowMatchId), client.readStatus()]);
          return { match, status };
        }
      : null,
    escrow.escrowMatchId,
    `${revision}:${escrow.state}:${escrow.settlement?.step ?? ""}`,
    tip.height
  );
  const proof = useFundingProof(view, entry);
  const match = chainMatch.data?.match ?? null;

  return (
    <section className={`staked ${phase.toLowerCase()}`} aria-label="Entry and prize">
      {hasEnd(view) ? null : (
        <div className="title">
          <h2>{phase === "ABORTED" ? `${stakeText(escrow.stakeLux)} entry` : phase === "LIVE" ? `${potText(escrow.stakeLux)} prize` : `${stakeText(escrow.stakeLux)} entry each`}</h2>
          {phase === "ABORTED" ? null : phase === "FUNDING" ? (
            <span className="muted">{potText(escrow.stakeLux)} prize</span>
          ) : proof?.status === "funded" ? (
            <Badge tone="success">Deposits confirmed</Badge>
          ) : null}
        </div>
      )}
      {!entry ? (
        <Notice tone="danger" title="We couldn’t verify this match.">
          <p>Don’t deposit. Reload the page.</p>
        </Notice>
      ) : (
        <>
          {phase === "FUNDING" ? <Funding view={view} entry={entry} match={match} /> : null}
          {proof && (proof.status === "rejected" || (proof.status === "pending" && phase === "LIVE")) ? (
            <p className="proof">
              <Badge tone={proof.status === "rejected" ? "danger" : "accent"}>{proof.status === "rejected" ? "Not confirmed" : "Confirming"}</Badge>{" "}
              {proof.status === "rejected" ? "We couldn’t confirm both entries, so the prize may not be paid." : "Your browser is still confirming both deposits."}
            </p>
          ) : null}
          {phase === "ABORTED" ? <p>This match was called off before the game began. Anything you paid in comes back to you.</p> : null}
          {hasEnd(view) ? <Payout view={view} match={match} /> : null}
          {match && (phase === "ENDED" || phase === "ABORTED") ? (
            <SelfService view={view} entry={entry} match={match} status={chainMatch.data?.status ?? null} />
          ) : null}
          {phase !== "LIVE" && chainMatch.error ? <p className="error-text">We can’t check this match right now. Still trying.</p> : null}
        </>
      )}
      {/* After the game they are in the "Verified" drawer. */}
      {phase === "ENDED" ? null : (
        <details>
          <summary>Match details</summary>
          <MatchFacts escrow={escrow}>
            {proof?.status === "funded" ? (
              <div>
                <dt>Deposits final</dt>
                <dd className="num">block {proof.blockHeight}</dd>
              </div>
            ) : null}
          </MatchFacts>
        </details>
      )}
    </section>
  );
}

/**
 * The hash the contract holds for this match, or null while it has none. `loading` only until the chain has answered or
 * failed for the first time: looking again later takes nothing back that was already said.
 */
export function useHashOnChain(view: MatchView): { hash: string | null; error: string | null; loading: boolean } {
  const { registry, clientFor, tip, revision } = useChain();
  const { escrow } = view;
  const entry = registry.contracts.find((c) => c.contractId === escrow?.contractId);
  const subject = escrow ? `${escrow.contractId}:${escrow.escrowMatchId}` : "";
  const [known, setKnown] = useState({ subject, hash: null as string | null });
  const final = known.subject === subject ? known.hash : null;
  const wanted = entry !== undefined && escrow !== null && final === null;
  const read = useLive(
    wanted
      ? async () => {
          const match = await clientFor(entry).readMatch(escrow.escrowMatchId);
          const hash = match && !/^0+$/.test(match.gameHash) ? match.gameHash : null;
          if (hash) setKnown({ subject, hash });
          return { hash };
        }
      : null,
    subject,
    `${revision}:${escrow?.settlement?.step ?? ""}`,
    tip.height
  );
  const missing = escrow !== null && entry === undefined ? "This contract isn't in this app's registry." : null;
  return { hash: final ?? read.data?.hash ?? null, error: missing ?? read.error, loading: wanted && read.data === null && read.error === null };
}

