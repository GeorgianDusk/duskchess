/** What became of the last transaction, in words for someone who cares about their money and not about blocks. */
import type { EscrowFn, TxState } from "@duskchess/escrow-client";
import { useChain } from "../chain/context";
import { Badge, Long, type Tone } from "./ui";

const NAMES: Readonly<Record<EscrowFn, string>> = {
  create_match: "Your deposit",
  join_match: "Your deposit",
  cancel_match: "Cancel match",
  begin_verification: "Submit the game",
  settle: "Submit the result",
  expire: "Close match",
  claim: "Claim payout",
  claim_for: "Send to player",
  set_paused: "Change pause switch",
};

/** It is on chain already, but a block that isn't final can still be taken back. */
const ALMOST = "Almost done. Don't send it again.";

export function describeTx(tx: TxState): { tone: Tone; badge: string; text: string } {
  switch (tx.phase) {
    case "signing":
      return { tone: "accent", badge: "In your wallet", text: "Approve it in your wallet to go on." };
    case "not_sent":
      return { tone: "neutral", badge: "Not sent", text: tx.message };
    case "following":
      if (tx.progress.stage === "in_block") {
        return tx.progress.tx.error === null
          ? { tone: "accent", badge: "Confirming", text: ALMOST }
          : { tone: "warning", badge: "Confirming", text: "There may be a problem. Wait for the final result before you try again." };
      }
      return tx.progress.stage === "waiting"
        ? { tone: "accent", badge: "Sent", text: "This usually takes about 30 seconds." }
        : { tone: "warning", badge: "Sent", text: "No update yet. Still trying." };
    case "final":
      return { tone: "success", badge: "Done", text: "Confirmed." };
    case "failed":
      return tx.alreadyDone
        ? { tone: "success", badge: "Already done", text: "Someone else sent the same action first, and the match shows the result you wanted." }
        : { tone: "danger", badge: "Failed", text: "It didn't go through. Only the network fee was charged." };
    case "timeout":
      return { tone: "warning", badge: "Still waiting", text: "This is taking longer than usual. It may still go through, so don't send it again yet." };
    case "uncorroborated":
      return { tone: "warning", badge: "Not confirmed", text: "We can't see the result yet. Check again before you send anything else." };
    case "mismatch":
      return { tone: "danger", badge: "Wrong transaction", text: "Your wallet returned a different transaction. Check your wallet before you try again." };
    case "unknown":
      return tx.visible === true
        ? { tone: "warning", badge: "Confirming", text: ALMOST }
        : { tone: "warning", badge: "Outcome unknown", text: "We can't tell if this was sent. Check your wallet before you try again." };
  }
}

export function TxPanel() {
  const { tx, dismiss, recheck, explorerUrl } = useChain();
  if (!tx) return null;
  const { state, entry } = tx;
  const { tone, badge, text } = describeTx(state);
  const hash = "hash" in state ? state.hash : null;
  const unclear = (state.phase === "unknown" && state.visible !== true) || state.phase === "mismatch";
  const busy = state.phase === "signing" || state.phase === "following";
  return (
    <section className={`tx ${tone}`} aria-live="polite" aria-label="Your transaction">
      <div className="tx-head">
        <h2>{NAMES[state.action.fn]}</h2>
        <Badge tone={tone}>{badge}</Badge>
        {entry.active ? null : <span className="muted">{entry.label}</span>}
      </div>
      <p>{text}</p>
      <div className="row">
        {/* The standalone recovery page names no other host, so there the hash itself has to do. */}
        {!hash ? null : explorerUrl ? (
          <a href={explorerUrl(hash)} target="_blank" rel="noreferrer">
            View transaction
          </a>
        ) : (
          <Long value={hash} />
        )}
        {"call" in state ? (
          <button type="button" onClick={recheck}>
            Check again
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
