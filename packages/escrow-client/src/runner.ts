/**
 * One transaction from click to finality. It sends at most once: every path after the wallet request
 * only reads.
 *
 * "Final" needs three things: a final receipt without an error, a receipt for exactly the call that
 * was asked for, and a contract state that shows its effect. Anything less is never a success.
 */
import type { NodeTransaction } from "@dusk-network/dusk-node";
import { canonicalAction, effectVisible, matchIdOf, mayBeLostRace, panicCode, type EscrowAction } from "#actions";
import type { EscrowClient } from "#escrow";
import { callMismatch, pollFinality, type ExpectedCall, type TxProgress } from "#funding";
import type { MatchRecord } from "#records";

/** `call` is what it takes to judge the same transaction again later without sending anything. */
export type TxState = Readonly<{ action: EscrowAction; account: string }> &
  (
    | Readonly<{ phase: "signing" }>
    | Readonly<{ phase: "not_sent"; message: string }>
    | Readonly<{ phase: "following"; hash: string; progress: TxProgress }>
    /** The receipt is for this exact call, and the contract shows its effect. */
    | Readonly<{ phase: "final"; hash: string; blockHeight: number; gasSpent: bigint }>
    /** The right call is final without an error, but the contract doesn't show its effect, or couldn't be read. */
    | Readonly<{ phase: "uncorroborated"; hash: string; blockHeight: number; visible: boolean | null; call: ExpectedCall }>
    /** The hash belongs to some other call, so it says nothing about this action. */
    | Readonly<{ phase: "mismatch"; hash: string; message: string; visible: boolean | null; call: ExpectedCall }>
    /** `alreadyDone` means someone else got the same result first, which is success. */
    | Readonly<{ phase: "failed"; hash: string; blockHeight: number; message: string; alreadyDone: boolean }>
    | Readonly<{ phase: "timeout"; hash: string; call: ExpectedCall }>
    /** `visible` is what the chain tip showed at the last check, or null if it couldn't be read. It is provisional. */
    | Readonly<{ phase: "unknown"; message: string; visible: boolean | null; hash: string | null; call: ExpectedCall | null }>
  );

/**
 * While true, no other action may be sent. An unclear outcome stays locked until a person clears it, and so does a
 * timeout: that transaction was sent, and it can still land.
 */
export const isLocked = (tx: TxState | null): boolean =>
  tx !== null && ["signing", "following", "timeout", "unknown", "uncorroborated", "mismatch"].includes(tx.phase);

/** Reads the chain for an action's result. Null when it couldn't be read. */
export async function lookForEffect(
  client: EscrowClient,
  action: EscrowAction,
  account: string
): Promise<{ visible: boolean | null; match: MatchRecord | null }> {
  try {
    const matchId = matchIdOf(action);
    const [match, status] = await Promise.all([
      matchId ? client.readMatch(matchId) : null,
      action.fn === "set_paused" ? client.readStatus() : null,
    ]);
    return { visible: effectVisible(action, account, match, status), match };
  } catch {
    return { visible: null, match: null };
  }
}

/** Turns a final receipt into an outcome. The only place that may answer "final". */
async function conclude(options: {
  client: EscrowClient;
  action: EscrowAction;
  account: string;
  hash: string;
  call: ExpectedCall;
  tx: NodeTransaction;
  /** Waits between reads when the effect isn't visible yet. One node may answer behind another. */
  pause?: () => Promise<void>;
}): Promise<TxState> {
  const { client, action, account, hash, call, tx, pause } = options;
  const base = { action, account, hash };

  const other = callMismatch(tx, call);
  if (other) {
    const { visible } = await lookForEffect(client, action, account);
    return { ...base, phase: "mismatch", message: other, visible, call };
  }

  let { visible } = await lookForEffect(client, action, account);
  for (let i = 0; pause && tx.error === null && visible !== true && i < 2; i++) {
    await pause();
    ({ visible } = await lookForEffect(client, action, account));
  }
  const { blockHeight, gasSpent } = tx;
  if (tx.error !== null) {
    const known = panicCode(tx.error);
    return {
      ...base,
      phase: "failed",
      blockHeight,
      message: known ? `${known.meaning} (${known.code})` : tx.error,
      alreadyDone: mayBeLostRace(tx.error) && visible === true,
    };
  }
  return visible === true
    ? { ...base, phase: "final", blockHeight, gasSpent }
    : { ...base, phase: "uncorroborated", blockHeight, visible, call };
}

/** Looks again at an outcome that wasn't settled. Only reads. Gives back the same state if nothing can be said. */
export async function recheckAction(client: EscrowClient, tx: TxState): Promise<TxState> {
  if (!("call" in tx)) return tx;
  const { action, account, hash, call } = tx;
  if (hash && call) {
    try {
      const receipt = await client.node.transaction(hash);
      if (receipt?.isFinal === true) return await conclude({ client, action, account, hash, call, tx: receipt });
    } catch {
      // An unanswered read settles nothing.
    }
  }
  if (tx.phase !== "unknown") return tx;
  return { ...tx, visible: (await lookForEffect(client, action, account)).visible };
}

export async function runAction(options: {
  client: EscrowClient;
  action: EscrowAction;
  account: string;
  onState: (state: TxState) => void;
  poll?: Pick<NonNullable<Parameters<typeof pollFinality>[2]>, "intervalMs" | "timeoutMs" | "sleep" | "now">;
}): Promise<TxState> {
  const { client, account } = options;
  const set = (state: TxState): TxState => {
    options.onState(state);
    return state;
  };
  // Once, up front: the checks, the call, the receipt and the effect are all about the same spelling of every ID.
  let action: EscrowAction;
  try {
    action = canonicalAction(options.action);
  } catch (error) {
    return set({ action: options.action, account, phase: "not_sent", message: error instanceof Error ? error.message : "This action can't be read." });
  }
  const base = { action, account };

  set({ ...base, phase: "signing" });
  // Fixed before the wallet is asked, so the receipt is compared with the request and not with itself.
  let argsHex: string;
  try {
    argsHex = await client.encodeHex(action);
  } catch (error) {
    return set({ ...base, phase: "not_sent", message: error instanceof Error ? error.message : "This action couldn't be encoded." });
  }
  const call: ExpectedCall = { contractId: client.entry.contractId, fnName: action.fn, argsHex };

  const sent = await client.submit(action, account);
  if (sent.kind === "not_sent") return set({ ...base, phase: "not_sent", message: sent.message });

  const unknown = async (message: string): Promise<TxState> => {
    const { visible } = await lookForEffect(client, action, account);
    return set({ ...base, phase: "unknown", message, visible, hash: sent.hash, call });
  };
  if (sent.kind === "unknown" && !sent.hash) return unknown(sent.message);

  const hash = sent.hash as string;
  set({ ...base, phase: "following", hash, progress: { stage: "waiting" } });
  const result = await pollFinality(client.node, hash, {
    ...options.poll,
    onProgress: (progress) => void set({ ...base, phase: "following", hash, progress }),
  });
  if (result.status === "timeout" || result.status === "stopped") {
    return sent.kind === "unknown" ? unknown(sent.message) : set({ ...base, phase: "timeout", hash, call });
  }

  const { intervalMs = 2_000, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } =
    options.poll ?? {};
  return set(await conclude({ client, action, account, hash, call, tx: result.tx, pause: () => sleep(intervalMs) }));
}
