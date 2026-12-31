/** Money back from any escrow ever deployed, with a Dusk node and nothing else (§2.9). */
import {
  DEFAULT_NODE_URL,
  evaluateAction,
  formatDusk,
  loadRecoverable,
  parseAccount,
  planRecovery,
  recoveryCommand,
  staleRecords,
  type ContractEntry,
  type EscrowAction,
  type EscrowStatus,
  type MatchRecord,
  type RecoveryPlan,
} from "@duskchess/escrow-client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useBlocks, useChain } from "../chain/context";
import { Badge, Command, Field, Long, Notice, StateBadge, Steady } from "../components/ui";
import { messageOf, useLive, useLoad, type Loaded } from "../lib/hooks";

const BUTTONS = { cancel_match: "Cancel match", expire: "Expire match", claim: "Claim", claim_for: "Send it to its owner" };
const FIRST = { cancel_match: "Cancel", expire: "Expire", claim: "Claim", claim_for: "Pay the owner" };

type CallName = NonNullable<RecoveryPlan["fnName"]>;

/** The match ID in a pasted ID or an old Phase 0 invite link, or null. */
export const matchIdFrom = (text: string): string | null =>
  (/^(?:0x)?([0-9a-f]{64})$/i.exec(text.trim()) ?? /\/m\/([0-9a-f]{64})\/?$/i.exec(text.trim()))?.[1]?.toLowerCase() ?? null;

function actionFor(fn: CallName, matchId: string, player: string | null): EscrowAction | null {
  if (fn !== "claim_for") return { fn, matchId };
  return player ? { fn, matchId, player } : null;
}

/** The `rusk-wallet` line for one step. `claim_for` waits for the driver to encode the player's key. */
function StepCommand(props: {
  entry: ContractEntry;
  fn: CallName;
  label: string;
  matchId: string;
  address: string | null;
  player: string | null;
}) {
  const { entry, fn, matchId, player } = props;
  const client = useChain().clientFor(entry);
  const action = actionFor(fn, matchId, player);
  const encoded = useLoad(action && fn === "claim_for" ? () => client.encodeHex(action) : null, `${entry.id}:${matchId}:${player}`, fn);
  if (!action) return null;
  if (fn === "claim_for" && !encoded.data) {
    return <p className="hint">{encoded.error ? `This command couldn't be prepared. ${encoded.error}` : "Preparing the command…"}</p>;
  }
  return (
    <Command
      label={props.label}
      text={recoveryCommand({ fnName: fn, contractId: entry.contractId, matchId, address: props.address, encodedArgs: encoded.data })}
    />
  );
}

/** `readAt` is a height the record is at least as new as, so the step never mixes a new block with an old record. */
function RecoverCard(props: {
  entry: ContractEntry;
  matchId: string;
  match: MatchRecord | null;
  status: EscrowStatus | null;
  viewer: string | null;
  readAt: bigint;
  /** The record may be out of date, so nothing can be sent or copied from it. */
  stale: boolean;
}) {
  const { entry, matchId, match, status, viewer, readAt, stale } = props;
  const { account, locked, send } = useChain();
  const plan = planRecovery({ match, height: readAt, viewer, signer: account });
  const action = plan.fnName ? actionFor(plan.fnName, matchId, plan.beneficiary) : null;
  const verdict = action && account && status ? evaluateAction(action, { match, status, height: readAt, account }) : null;
  // The beneficiary must send `cancel_match` and `claim`. Any funded account can send the others.
  const address = account ?? viewer;
  return (
    <li className="recover-card">
      <div className="title">
        <h3>{plan.headline}</h3>
        {match ? <StateBadge state={match.state} /> : null}
      </div>
      <p>{plan.detail}</p>
      <Long value={matchId} />
      {plan.fnName && action ? (
        <>
          <div className="row">
            {account ? (
              <button type="button" className="primary" disabled={locked || stale || !verdict?.ok} onClick={() => send(entry, action)}>
                {BUTTONS[plan.fnName]}
              </button>
            ) : stale ? null : (
              <span className="muted">Connect a wallet to do this here, or use the command below.</span>
            )}
            {verdict && !verdict.ok ? <span className="muted">{verdict.reason}</span> : null}
          </div>
          {stale ? (
            <p className="hint">This match may have changed, so its command is hidden until the match is read again.</p>
          ) : (
            <StepCommand
              entry={entry}
              fn={plan.fnName}
              label={plan.then ? `First, ${FIRST[plan.fnName].toLowerCase()} with rusk-wallet` : `${FIRST[plan.fnName]} with rusk-wallet`}
              matchId={matchId}
              address={address}
              player={plan.beneficiary}
            />
          )}
          {plan.then && !stale ? (
            <StepCommand
              entry={entry}
              fn={plan.then}
              label={`Once that is final, ${FIRST[plan.then].toLowerCase()} with rusk-wallet`}
              matchId={matchId}
              address={address}
              player={plan.beneficiary}
            />
          ) : null}
        </>
      ) : null}
    </li>
  );
}

function StaleNotice({ why, retry, title = "These records couldn't be refreshed" }: { why: string; retry: () => void; title?: string }) {
  return (
    <Notice tone="danger" title={title}>
      <p>{why}</p>
      <p>What you see may be out of date, so its buttons and commands are off. Try again, or use another node.</p>
      <button type="button" onClick={retry}>
        Try again
      </button>
    </Notice>
  );
}

/** `catchingUp` is no failure: it ends by itself with the next look at the chain. */
type Staleness = Readonly<{ why: string; catchingUp: boolean }>;

/** When the chain can't be read, no new block arrives to trigger a refresh, so that counts as a failed one. */
function useStaleness(loaded: { data: { readAt: bigint } | null; error: string | null }): Staleness | null {
  const { tip } = useChain();
  if (!loaded.data) return null;
  const { readAt } = loaded.data;
  const error = loaded.error ?? tip.error;
  const why = staleRecords({ readAt, height: tip.height, error });
  // The height is polled on its own, so a record can be read before its first answer, or in the block after its last one.
  return why === null ? null : { why, catchingUp: error === null && (tip.height === null || tip.height < readAt) };
}

/** Buttons and commands are off either way. Only a real failure is worth an alarm. */
function Stale({ stale, ...rest }: { stale: Staleness | null; retry: () => void; title?: string }) {
  if (!stale) return null;
  return stale.catchingUp ? <p className="muted">Waiting for the latest block…</p> : <StaleNotice why={stale.why} {...rest} />;
}

type Held = Awaited<ReturnType<typeof loadRecoverable>> & Readonly<{ readAt: bigint; status: EscrowStatus }>;
type HeldProps = Readonly<{ entry: ContractEntry; viewer: string; lookups: number; retry: () => void }>;

/** The matches of one escrow that hold the viewer's money: from the start, or from where an earlier search stopped. */
function useHeld({ entry, viewer, lookups }: HeldProps, after?: string): Loaded<Held> {
  const { clientFor, nodeUrl, revision, tip } = useChain();
  const client = clientFor(entry);
  return useLive(
    async () => {
      // The height comes first, so each record is at least as new as `readAt`.
      const readAt = await client.readHeight();
      const [status, held] = await Promise.all([client.readStatus(), loadRecoverable(client, viewer, after)]);
      return { readAt, status, ...held };
    },
    `${entry.id}:${viewer}:${nodeUrl}`,
    // A new match can move the place where the search before this one stops. This list stays up while it is read again.
    `${revision}:${lookups}:${after ?? ""}`,
    tip.height
  );
}

/** What one search found, then the search behind it once someone asks for that. `earlier` counts the matches above. */
function HeldList({ found, earlier, ...props }: HeldProps & { found: Loaded<Held>; earlier: number }) {
  const { entry, viewer, retry } = props;
  const [more, setMore] = useState(false);
  const stale = useStaleness(found);
  const { data } = found;
  if (!data) {
    return found.error ? (
      <Notice tone="danger" title="Couldn't read this contract">
        <p>{found.error}</p>
        <p>This doesn't mean that nothing is there. Try another node.</p>
      </Notice>
    ) : (
      <p className="muted">Reading the contract…</p>
    );
  }
  const { matches, truncated, nextCursor } = data;
  const total = earlier + matches.length;
  return (
    <>
      <Stale stale={stale} retry={retry} />
      {matches.length === 0 && !truncated && stale === null ? (
        <p className="muted">{total ? "That was all. No more matches here hold DUSK for this account." : "No match here holds DUSK for this account."}</p>
      ) : null}
      {truncated && nextCursor === null ? (
        <Notice tone="warning" title="This list may be incomplete">
          <p>The contract holds more matches than could be searched. Look up any match that is missing by its ID below.</p>
        </Notice>
      ) : null}
      <ul className="cards">
        {matches.map(({ matchId, match, error }) =>
          error ? (
            <li key={matchId} className="recover-card">
              <Long value={matchId} />
              <p className="error-text">{error}</p>
            </li>
          ) : (
            <RecoverCard
              key={matchId}
              entry={entry}
              matchId={matchId}
              match={match}
              status={data.status}
              viewer={viewer}
              readAt={data.readAt}
              stale={stale !== null}
            />
          )
        )}
      </ul>
      {nextCursor === null ? null : more ? (
        <MoreHeld {...props} after={nextCursor} earlier={total} />
      ) : (
        <Notice tone="warning" title="This list may be incomplete">
          <p>The contract holds more matches than one search covers. Go on from here, or look up a match by its ID below.</p>
          <button type="button" onClick={() => setMore(true)}>
            Load more matches
          </button>
        </Notice>
      )}
    </>
  );
}

function MoreHeld({ after, earlier, ...props }: HeldProps & { after: string; earlier: number }) {
  const box = useRef<HTMLDivElement>(null);
  // The button that was pressed is gone, so the focus goes to what came in its place.
  useEffect(() => box.current?.focus({ preventScroll: true }), []);
  return (
    <div ref={box} className="stack" tabIndex={-1} role="group" aria-label={`More matches in the ${props.entry.label}`}>
      <HeldList {...props} found={useHeld(props, after)} earlier={earlier} />
    </div>
  );
}

/** One escrow and every match in it that holds the viewer's money. */
function ContractSection(props: HeldProps) {
  const { entry, viewer } = props;
  const { nodeUrl } = useChain();
  const found = useHeld(props);
  return (
    <section aria-label={entry.label}>
      <div className="title">
        <h2>{entry.label}</h2>
        <Badge tone={entry.active ? "accent" : "neutral"}>{entry.active ? "In use" : "Old"}</Badge>
        {found.data?.status.paused ? <Badge tone="warning">Paused</Badge> : null}
      </div>
      <HeldList key={`${viewer}:${nodeUrl}`} {...props} found={found} earlier={0} />
    </section>
  );
}

/** One match ID in one escrow, read on its own, so an escrow that is slow or hangs can't hold back what another one says. */
function OneContractLookup(props: {
  entry: ContractEntry;
  matchId: string;
  viewer: string | null;
  lookups: number;
  retry: () => void;
  /** Hears whether this escrow was read and has no such match. */
  onAbsent: (id: ContractEntry["id"], absent: boolean) => void;
}) {
  const { entry, matchId, viewer, lookups, retry, onAbsent } = props;
  const { clientFor, nodeUrl, revision, tip } = useChain();
  const client = clientFor(entry);
  const found = useLive(
    async () => {
      const readAt = await client.readHeight();
      try {
        const [match, status] = await Promise.all([client.readMatch(matchId), client.readStatus()]);
        return { readAt, match, status, error: null };
      } catch (error) {
        return { readAt, match: null, status: null, error: messageOf(error) };
      }
    },
    `${entry.id}:${matchId}:${nodeUrl}`,
    `${revision}:${lookups}`,
    tip.height
  );
  const stale = useStaleness(found);
  const { data } = found;
  const failed = data ? data.error : found.error;
  const absent = data !== null && data.match === null && failed === null && stale === null;
  useEffect(() => onAbsent(entry.id, absent), [onAbsent, entry.id, absent]);
  return (
    <>
      {!data && found.loading ? <p className="muted">Reading the {entry.label}…</p> : null}
      <Stale stale={stale} title={`The ${entry.label} couldn't be refreshed`} retry={retry} />
      {data?.match ? (
        <ul className="cards">
          <RecoverCard
            entry={entry}
            matchId={matchId}
            match={data.match}
            status={data.status}
            viewer={viewer}
            readAt={data.readAt}
            stale={stale !== null}
          />
        </ul>
      ) : null}
      {failed !== null ? (
        <Notice tone="danger" title={`Couldn't read the ${entry.label}`}>
          <p>{failed}</p>
          <p>These commands need neither this page nor its driver. Each one works only when the match is in the right state.</p>
          {(["cancel_match", "expire", "claim"] as const).map((fn) => (
            <StepCommand key={fn} entry={entry} fn={fn} label={FIRST[fn]} matchId={matchId} address={viewer} player={null} />
          ))}
        </Notice>
      ) : null}
    </>
  );
}

/** Looks for one match ID in every escrow. Give it a new `key` for another match or node, so no old answer counts. */
function OneMatch(props: { matchId: string; viewer: string | null; lookups: number; retry: () => void }) {
  const { registry } = useChain();
  const [absent, setAbsent] = useState<Readonly<Record<string, boolean>>>({});
  const onAbsent = useCallback(
    (id: string, now: boolean) => setAbsent((old) => ((old[id] ?? false) === now ? old : { ...old, [id]: now })),
    []
  );
  // Only once every escrow has answered. One that is still being read, or couldn't be, may have the match.
  const nowhere = registry.contracts.every((entry) => absent[entry.id]);
  return (
    <>
      {nowhere ? <p>No Dusk.Chess escrow has a match with this ID. Check the ID.</p> : null}
      {registry.contracts.map((entry) => (
        <OneContractLookup key={entry.id} entry={entry} {...props} onAbsent={onAbsent} />
      ))}
    </>
  );
}

function NodeForm() {
  const { nodeUrl, changeNode, tip } = useChain();
  const [text, setText] = useState(nodeUrl);
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const use = async (url: string): Promise<void> => {
    setState({ busy: true, error: null });
    try {
      await changeNode(url);
      setState({ busy: false, error: null });
    } catch (error) {
      setState({ busy: false, error: messageOf(error) });
    }
  };
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void use(text);
      }}
    >
      <Field
        label="Dusk node"
        error={state.error}
        hint={tip.facts ? `In use, on chainId 2, version ${tip.facts.version}` : "If this node is down, use any other testnet node."}
      >
        {(ids) => <input {...ids} className="mono" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />}
      </Field>
      <div className="row">
        <button type="submit" disabled={state.busy || text.trim() === nodeUrl}>
          <Steady or="Use this node">{state.busy ? "Checking…" : "Use this node"}</Steady>
        </button>
        {nodeUrl !== DEFAULT_NODE_URL || text !== DEFAULT_NODE_URL ? (
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setText(DEFAULT_NODE_URL);
              void use(DEFAULT_NODE_URL);
            }}
          >
            Reset
          </button>
        ) : null}
      </div>
    </form>
  );
}

function ContractFacts({ entry }: { entry: ContractEntry }) {
  const { clientFor, nodeUrl } = useChain();
  const { data } = useLoad(() => clientFor(entry).readStatus(), `${entry.id}:${nodeUrl}`, "");
  return (
    <li>
      <h3>{entry.label}</h3>
      <dl className="facts">
        <div>
          <dt>Contract</dt>
          <dd>
            <Long value={entry.contractId} />
          </dd>
        </div>
        <div>
          <dt>Driver SHA-256</dt>
          <dd>
            <Long value={entry.driverSha256} />
          </dd>
        </div>
        {data ? (
          <div>
            <dt>Holds now</dt>
            <dd className="num">
              {formatDusk(data.totalLockedLux)} {data.maxTotalLockedLux === 0n ? "(no cap)" : `of ${formatDusk(data.maxTotalLockedLux)}`}
            </dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}

export function Recover() {
  const { account, registry, nodeUrl, tip } = useChain();
  useBlocks();
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [lookups, setLookups] = useState(0);
  const [idText, setIdText] = useState("");
  const [manualId, setManualId] = useState<string | null>(null);
  const [idError, setIdError] = useState<string | null>(null);
  const viewer = asked ?? account;
  const retry = (): void => setLookups((n) => n + 1);

  const lookUp = (event: FormEvent): void => {
    event.preventDefault();
    try {
      setAsked(typed.trim() ? parseAccount(typed) : null);
      setAccountError(null);
      retry();
    } catch (error) {
      setAccountError(messageOf(error));
    }
  };
  const lookUpId = (event: FormEvent): void => {
    event.preventDefault();
    const id = matchIdFrom(idText);
    setManualId(id);
    setIdError(id ? null : "Paste a 64-character match ID.");
    retry();
  };

  return (
    <div className="columns">
      <div>
        {tip.error ? (
          <Notice tone="danger" title="The chain can't be read right now">
            <p>{tip.error}</p>
          </Notice>
        ) : null}
        <section>
          <h1>Recover your stake</h1>
          <p className="lead">
            This page needs no Dusk.Chess server. It reads every Dusk.Chess escrow through a Dusk node and shows the one next step
            for each match that holds your DUSK.
          </p>
          <form onSubmit={lookUp} className="stack">
            <Field
              label="Public account"
              error={accountError}
              hint={
                account && !asked
                  ? "Showing your connected account. Paste another to look it up instead."
                  : "Looking needs no wallet. Connect one, or paste an account."
              }
            >
              {(ids) => (
                <input
                  {...ids}
                  className="mono"
                  value={typed}
                  placeholder={account ?? ""}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setTyped(e.target.value)}
                />
              )}
            </Field>
            <button type="submit" className="primary">
              Find my matches
            </button>
          </form>
        </section>
        {viewer
          ? registry.contracts.map((entry) => (
              <ContractSection key={entry.id} entry={entry} viewer={viewer} lookups={lookups} retry={retry} />
            ))
          : null}
        <section>
          <h2>Look up one match</h2>
          <form onSubmit={lookUpId} className="stack">
            <Field label="Match ID" error={idError}>
              {(ids) => (
                <input {...ids} className="mono" value={idText} spellCheck={false} onChange={(e) => setIdText(e.target.value)} />
              )}
            </Field>
            <button type="submit">Look up</button>
          </form>
          {manualId ? (
            <OneMatch key={`${manualId}:${nodeUrl}`} matchId={manualId} viewer={viewer} lookups={lookups} retry={retry} />
          ) : null}
        </section>
      </div>
      <aside>
        <section>
          <h2>Connection</h2>
          <NodeForm />
        </section>
        <section>
          <h2>Every Dusk.Chess escrow</h2>
          <ul className="contracts">
            {registry.contracts.map((entry) => (
              <ContractFacts key={entry.id} entry={entry} />
            ))}
          </ul>
          {registry.problems.length ? (
            <Notice tone="neutral" title="No Phase 1 escrow in this build">
              {registry.problems.map((problem) => (
                <p key={problem}>{problem}</p>
              ))}
            </Notice>
          ) : null}
        </section>
      </aside>
    </div>
  );
}
