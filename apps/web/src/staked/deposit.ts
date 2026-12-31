/**
 * How far this player's own deposit is. The wallet knows first, then the chain, and the server last. Once the money is
 * on its way nothing here goes back to "not paid" by itself, so nobody is ever asked to pay twice.
 */
import type { ContractEntry, MatchRecord, TxState } from "@duskchess/escrow-client";
import type { EscrowView, MatchView } from "@duskchess/protocol";
import { useEffect, useState } from "react";
import { useChain } from "../chain/context";
import { useLive } from "../lib/hooks";

export type DepositFn = "create_match" | "join_match";
export type DepositStage =
  /** The wallet is asking. */
  | "wallet"
  /** Sent, and in no block yet as far as we know. */
  | "sent"
  /** The chain shows it, but could still take it back. */
  | "included"
  | "confirmed"
  /** Nobody can say. The transaction panel explains it. */
  | "unclear";

/** Null when no money left the wallet. */
export function stageOf(state: TxState): DepositStage | null {
  switch (state.phase) {
    case "signing":
      return "wallet";
    case "not_sent":
      return null;
    case "following":
      return state.progress.stage === "in_block" && state.progress.tx.error === null ? "included" : "sent";
    case "timeout":
      return "sent";
    case "final":
      return "confirmed";
    case "failed":
      return state.alreadyDone ? "confirmed" : null;
    case "unknown":
      return state.visible === true ? "included" : "unclear";
    case "uncorroborated":
    case "mismatch":
      return "unclear";
  }
}

type Kept = Readonly<{ stage: "sent" | "included" | "confirmed"; hash: string | null }>;
const keyOf = (escrowMatchId: string, fn: DepositFn): string => `duskchess.deposit.${escrowMatchId}.${fn}`;

function read(key: string): Kept | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(key) ?? "null") as Kept | null;
    return kept && ["sent", "included", "confirmed"].includes(kept.stage) ? kept : null;
  } catch {
    return null;
  }
}
function write(key: string, kept: Kept | null): void {
  try {
    if (kept) sessionStorage.setItem(key, JSON.stringify(kept));
    else sessionStorage.removeItem(key);
  } catch {
    // Then only a reload forgets it, and the chain still shows the deposit.
  }
}

export const depositFn = (view: MatchView & { escrow: EscrowView }): DepositFn =>
  view.escrow.creator === view.you ? "create_match" : "join_match";

/** `match` is what the chain shows now, or null while it shows nothing. */
export function useDepositStage(
  view: MatchView & { escrow: EscrowView },
  entry: ContractEntry | null,
  match: MatchRecord | null
): Readonly<{ stage: DepositStage | null; hash: string | null }> {
  const { tx, tip, clientFor } = useChain();
  const { escrowMatchId } = view.escrow;
  const fn = depositFn(view);
  const key = keyOf(escrowMatchId, fn);
  const [memory, setMemory] = useState<{ key: string; kept: Kept | null }>(() => ({ key, kept: read(key) }));
  const kept = memory.key === key ? memory.kept : read(key);

  const state = tx && tx.state.action.fn === fn && tx.state.action.matchId === escrowMatchId ? tx.state : null;
  const live = state ? stageOf(state) : null;
  const liveHash = state && "hash" in state ? state.hash : null;
  useEffect(() => {
    // While the wallet asks, what came before still counts for nothing.
    if (!state || live === "wallet") return;
    const next = live === null || live === "unclear" ? null : { stage: live, hash: liveHash };
    // A final transaction whose effect isn't visible was paid all the same.
    if (state.phase === "uncorroborated") return;
    write(key, next);
    setMemory({ key, kept: next });
  }, [key, live, liveHash, state?.phase]);

  // After a reload nothing follows the transaction any more, so its receipt is looked up here.
  const lost = view.phase === "FUNDING" && state === null && kept !== null && kept.stage !== "confirmed" ? kept.hash : null;
  useLive(
    entry && lost
      ? async () => {
          const receipt = await clientFor(entry).node.transaction(lost);
          if (receipt?.isFinal !== true) return null;
          const next = receipt.error === null ? ({ stage: "confirmed", hash: lost } as const) : null;
          write(key, next);
          setMemory({ key, kept: next });
          return null;
        }
      : null,
    `${key}:${lost}`,
    "",
    tip.height
  );

  const onChain = match !== null && (fn === "create_match" || match.fundedAt > 0n);
  const stage = state && live !== null ? live : state ? null : (kept?.stage ?? null);
  const hash = liveHash ?? kept?.hash ?? null;
  if (onChain && stage !== "confirmed") return { stage: "included", hash };
  return { stage, hash };
}
