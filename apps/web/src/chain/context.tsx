/** The wallet, the Dusk node and every escrow. This file knows no game server, and the recovery page uses it too. */
import { createDuskWallet, normalizeNodeUrl, type DuskWallet } from "@dusk-network/connect";
import {
  DEFAULT_NODE_URL,
  isLocked,
  openEscrow,
  recheckAction,
  runAction,
  ValueError,
  type ContractEntry,
  type ContractRegistry,
  type EscrowAction,
  type EscrowClient,
  type EscrowStatus,
  type NodeFacts,
  type TxState,
} from "@duskchess/escrow-client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { REGISTRY } from "../config/contracts";
import { messageOf } from "../lib/hooks";

/** While something on screen waits for the chain, such as a deposit or a payout. */
const FAST_POLL_MS = 2_500;
/** Otherwise only the pause switch and the height in the footer matter. A block takes about this long. */
const SLOW_POLL_MS = 10_000;

export type Tip = Readonly<{
  height: bigint | null;
  facts: NodeFacts | null;
  /** Why the node couldn't be read. It says nothing about any one escrow. */
  error: string | null;
  /** Of the active escrow, as last read. Null if there is none or it was never read. */
  status: EscrowStatus | null;
  /** Why the last read of `status` failed. The node and every other escrow may be fine. */
  statusError: string | null;
}>;

/** A transaction and the escrow it belongs to. */
export type RunningTx = Readonly<{ entry: ContractEntry; state: TxState }>;

export type Chain = Readonly<{
  wallet: DuskWallet;
  /** The connected public account, or null. */
  account: string | null;
  registry: ContractRegistry;
  clientFor(entry: ContractEntry): EscrowClient;
  nodeUrl: string;
  /** Switches nodes once the new one answers on `dusk:2`. Throws otherwise. */
  changeNode(url: string): Promise<void>;
  tip: Tip;
  /** Goes up whenever a transaction ends, so views know to read again. */
  revision: number;
  tx: RunningTx | null;
  locked: boolean;
  /** Sends one action once. `onState` hears every step. */
  send(entry: ContractEntry, action: EscrowAction, onState?: (state: TxState) => void): void;
  /** After an unclear outcome: look again without sending anything. */
  recheck(): void;
  /** Clears a finished transaction, or an unknown one that the person has checked. */
  dismiss(): void;
  explorerUrl: ((hash: string) => string) | null;
  /** Used by `useBlocks`. */
  watchBlocks(): () => void;
}>;

const ChainContext = createContext<Chain | null>(null);

export function useChain(): Chain {
  const chain = useContext(ChainContext);
  if (!chain) throw new Error("useChain needs a ChainProvider");
  return chain;
}

/** Asks for a fresh block height every few seconds while the caller is on screen. */
export function useBlocks(on = true): Tip {
  const { tip, watchBlocks } = useChain();
  useEffect(() => (on ? watchBlocks() : undefined), [on, watchBlocks]);
  return tip;
}

type Polled<T> = Readonly<{ data: T | null; error: string | null }>;
const NOTHING = { data: null, error: null };

const readNode = async (client: EscrowClient): Promise<{ facts: NodeFacts; height: bigint }> => {
  const [facts, height] = await Promise.all([client.checkNode(), client.readHeight()]);
  return { facts, height };
};
const readStatus = (client: EscrowClient): Promise<EscrowStatus> => client.readStatus();

/** Repeats one read while the page is visible, and keeps the last answer when it fails. `read` must not change. */
function usePolled<T>(client: EscrowClient | null, read: (client: EscrowClient) => Promise<T>, fast: boolean, revision: number): Polled<T> {
  const [state, setState] = useState<{ client: EscrowClient | null; polled: Polled<T> }>({ client, polled: NOTHING });
  useEffect(() => {
    if (!client) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (document.visibilityState !== "hidden") {
        try {
          const data = await read(client);
          if (!stopped) setState({ client, polled: { data, error: null } });
        } catch (error) {
          if (!stopped) {
            setState((old) => ({ client, polled: { data: old.client === client ? old.polled.data : null, error: messageOf(error) } }));
          }
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), fast ? FAST_POLL_MS : SLOW_POLL_MS);
    };
    const onVisible = (): void => {
      if (document.visibilityState === "hidden") return;
      clearTimeout(timer);
      void tick();
    };
    void tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, read, fast, revision]);
  return state.client === client ? state.polled : NOTHING;
}

/** Two separate reads, so an active escrow that fails or hangs can't make the records of an old one look out of date. */
function useTip(client: EscrowClient | null, readsStatus: boolean, fast: boolean, revision: number): Tip {
  const node = usePolled(client, readNode, fast, revision);
  const status = usePolled(readsStatus ? client : null, readStatus, fast, revision);
  return {
    height: node.data?.height ?? null,
    facts: node.data?.facts ?? null,
    error: node.error,
    status: status.data,
    statusError: status.error,
  };
}

export type ChainOverrides = Readonly<{ wallet?: DuskWallet; registry?: ContractRegistry; fetch?: typeof fetch }>;

export function ChainProvider(props: {
  children: ReactNode;
  explorerUrl?: (hash: string) => string;
  overrides?: ChainOverrides | undefined;
}) {
  const { overrides } = props;
  const [wallet] = useState(() => overrides?.wallet ?? createDuskWallet());
  const registry = overrides?.registry ?? REGISTRY;
  const customFetch = overrides?.fetch;

  const walletState = useSyncExternalStore(
    useCallback((notify: () => void) => wallet.subscribe(notify), [wallet]),
    () => wallet.state
  );
  const account = walletState.session.status === "connected" ? walletState.session.profile.account : null;

  const [nodeUrl, setNodeUrl] = useState(DEFAULT_NODE_URL);
  const open = useCallback(
    (entry: ContractEntry, url: string): EscrowClient =>
      openEscrow({ entry, nodeUrl: url, wallet, ...(customFetch ? { fetch: customFetch } : {}) }),
    [wallet, customFetch]
  );
  const clients = useMemo(() => new Map(registry.contracts.map((entry) => [entry.id, open(entry, nodeUrl)])), [registry, open, nodeUrl]);
  const clientFor = useCallback((entry: ContractEntry) => clients.get(entry.id) ?? open(entry, nodeUrl), [clients, open, nodeUrl]);

  const changeNode = useCallback(
    async (text: string) => {
      const url = normalizeNodeUrl(text.trim());
      if (!url) throw new ValueError("Enter an https address, or http for a node on this computer.");
      const [entry] = registry.contracts;
      if (entry) await open(entry, url).checkNode();
      setNodeUrl(url);
    },
    [open, registry]
  );

  const [watchers, setWatchers] = useState(0);
  const watchBlocks = useCallback(() => {
    setWatchers((n) => n + 1);
    return () => setWatchers((n) => n - 1);
  }, []);

  const [revision, setRevision] = useState(0);
  const [tx, setTx] = useState<RunningTx | null>(null);
  // A ref as well as state: two clicks in one frame must not both pass the lock.
  const running = useRef(false);
  const main = registry.active ?? registry.contracts[0];
  const tip = useTip(main ? clientFor(main) : null, registry.active !== null, watchers > 0, revision);
  const locked = isLocked(tx?.state ?? null);

  const send: Chain["send"] = (entry, action, onState) => {
    if (!account || running.current || locked) return;
    running.current = true;
    const set = (state: TxState): void => {
      setTx({ entry, state });
      onState?.(state);
    };
    void runAction({ client: clientFor(entry), action, account, onState: set })
      .catch((error: unknown) =>
        // Nothing here is expected to throw. If it does, the outcome isn't known.
        set({ action, account, phase: "unknown", message: messageOf(error), visible: null, hash: null, call: null })
      )
      .finally(() => {
        running.current = false;
        setRevision((n) => n + 1);
      });
  };

  const recheck = (): void => {
    if (!tx || !("call" in tx.state)) return;
    const checking = tx;
    void recheckAction(clientFor(checking.entry), checking.state).then((state) => {
      setTx((now) => (now === checking ? { ...checking, state } : now));
      setRevision((n) => n + 1);
    });
  };

  const chain: Chain = {
    wallet,
    account,
    registry,
    clientFor,
    nodeUrl,
    changeNode,
    tip,
    revision,
    tx,
    locked,
    send,
    recheck,
    dismiss: () => {
      if (!running.current) setTx(null);
    },
    explorerUrl: props.explorerUrl ?? null,
    watchBlocks,
  };
  return <ChainContext value={chain}>{props.children}</ChainContext>;
}
