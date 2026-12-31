import { formatDusk, type EscrowFn, type TxState } from "@duskchess/escrow-client";
import { useChain } from "../chain/context";
import { Badge, Long, type Tone } from "./ui";

const NAMES: Readonly<Record<EscrowFn, string>> = {
  create_match: "Your deposit",
  join_match: "Your deposit",
  cancel_match: "Cancel match",
  begin_verification: "Commit game hash",
  settle: "Settle match",
  expire: "Expire match",
  claim: "Claim payout",
  claim_for: "Send payout to its owner",
  set_paused: "Change pause switch",
};

/** Reads run at the tip, and a tip block can still be reverted. */
export const PROVISIONAL = "Visible at chain tip — awaiting finality; do not resend automatically.";

export function describeTx(tx: TxState): { tone: Tone; badge: string; text: string } {
  switch (tx.phase) {
    case "signing":
      return { tone: "accent", badge: "In your wallet", text: "Checking the chain, then asking your wallet to approve." };
    case "not_sent":
      return { tone: "neutral", badge: "Not sent", text: tx.message };
    case "following":
      if (tx.progress.stage === "in_block") {
        const { blockHeight, error } = tx.progress.tx;
        return error === null
          ? { tone: "accent", badge: "Not final yet", text: `In block ${blockHeight}. Waiting for that block to become final.` }
          : { tone: "warning", badge: "Not final yet", text: `Block ${blockHeight} reports an error. Waiting for finality to confirm it.` };
      }
      return tx.progress.stage === "waiting"
        ? { tone: "accent", badge: "Sent", text: "Waiting for a block. This usually takes about 30 seconds." }
        : { tone: "warning", badge: "Sent", text: "The node isn't answering. Still trying." };
    case "final":
      return {
        tone: "success",
        badge: "Final",
        text: `Final in block ${tx.blockHeight}. Gas used was ${tx.gasSpent}, or ${formatDusk(tx.gasSpent)} at 1 LUX.`,
      };
    case "failed":
      return tx.alreadyDone
        ? { tone: "success", badge: "Already done", text: "Someone else sent the same action first, and the match shows the result you wanted." }
        : { tone: "danger", badge: "Failed", text: `Final in block ${tx.blockHeight}, but it failed. ${tx.message}` };
    case "timeout":
      return {
        tone: "warning",
        badge: "Still waiting",
        text: "It was sent, but it isn't final after 5 minutes. It can still land, so check the match before sending anything else.",
      };
    case "uncorroborated":
      return {
        tone: "warning",
        badge: "Not confirmed",
        text: `The transaction is final in block ${tx.blockHeight}, but ${
          tx.visible === null ? "the contract couldn't be read to confirm its effect" : "the contract doesn't show its effect"
        }. It doesn't count as done. Check the chain again before sending anything else.`,
      };
    case "mismatch":
      return {
        tone: "danger",
        badge: "Wrong transaction",
        text: `The hash from your wallet belongs to a different transaction: ${tx.message}. It says nothing about this action, which may still have been sent. Check your wallet before you send it again.`,
      };
    case "unknown":
      if (tx.visible === true) return { tone: "warning", badge: "Provisional", text: PROVISIONAL };
      return {
        tone: "warning",
        badge: "Outcome unknown",
        text:
          tx.visible === false
            ? `${tx.message} The chain doesn't show it yet, but it could still land.`
            : `${tx.message} The chain couldn't be read just now.`,
      };
  }
}

/** The same for players, who care about their money and not about blocks. */
const PLAIN_NAMES: Partial<Record<EscrowFn, string>> = {
  cancel_match: "Cancel & refund",
  begin_verification: "Submit the game",
  settle: "Submit the result",
};

function plainTx(tx: TxState): ReturnType<typeof describeTx> {
  if (tx.phase === "signing") return { tone: "accent", badge: "In your wallet", text: "Approve it in your wallet to go on." };
  if (tx.phase === "following" && tx.progress.stage === "waiting") return { tone: "accent", badge: "Sent", text: "This usually takes about 30 seconds." };
  if (tx.phase === "following" && tx.progress.stage === "in_block" && tx.progress.tx.error === null) {
    return { tone: "accent", badge: "Confirming", text: "Almost done. Waiting for the final confirmation." };
  }
  if (tx.phase === "final") return { tone: "success", badge: "Done", text: "Confirmed." };
  return describeTx(tx);
}

/** `plain` leaves out what only matters on the recovery page. */
export function TxPanel({ plain = false }: { plain?: boolean }) {
  const { tx, dismiss, recheck, explorerUrl } = useChain();
  if (!tx) return null;
  const { state, entry } = tx;
  const { tone, badge, text } = plain ? plainTx(state) : describeTx(state);
  const hash = "hash" in state ? state.hash : null;
  const unclear = (state.phase === "unknown" && state.visible !== true) || state.phase === "mismatch";
  const busy = state.phase === "signing" || state.phase === "following";
  return (
    <section className={`tx ${tone}`} aria-live="polite" aria-label="Your transaction">
      <div className="tx-head">
        <h2>{(plain && PLAIN_NAMES[state.action.fn]) || NAMES[state.action.fn]}</h2>
        <Badge tone={tone}>{badge}</Badge>
        {entry.active ? null : <span className="muted">{entry.label}</span>}
      </div>
      <p>{text}</p>
      <div className="row">
        {hash && !(plain && explorerUrl) ? <Long value={hash} /> : null}
        {hash && explorerUrl ? (
          <a href={explorerUrl(hash)} target="_blank" rel="noreferrer">
            {plain ? "View transaction" : "View on the explorer"}
          </a>
        ) : null}
        {"call" in state ? (
          <button type="button" onClick={recheck}>
            Check the chain again
          </button>
        ) : null}
        {!busy ? (
          <button type="button" className="quiet" onClick={dismiss}>
            {unclear ? "I checked my wallet and it wasn't sent" : "Dismiss"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
