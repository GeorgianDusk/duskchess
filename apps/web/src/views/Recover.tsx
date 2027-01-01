/** Money back from any escrow ever deployed, with a Dusk node and nothing else (§2.9). */
import {
  DEFAULT_NODE_URL,
  evaluateAction,
  formatDusk,
  heldFor,
  parseAccount,
  planRecovery,
  readRecoverableMatches,
  recoveryCommand,
  staleRecords,
  type ContractEntry,
  type EscrowAction,
  type EscrowStatus,
  type MatchRecord,
  type RecoverableMatches,
  type RecoveryPlan,
} from "@duskchess/escrow-client";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useBlocks, useChain } from "../chain/context";
import { WalletButton } from "../components/Frame";
import { Badge, Command, Field, Long, Notice, StateBadge, Steady } from "../components/ui";
import { messageOf, useLive, useLoad, type Loaded } from "../lib/hooks";

const BUTTONS = { cancel_match: "Cancel match", expire: "Close match", claim: "Claim", claim_for: "Send to player" };
/** The same steps before "with rusk-wallet". */
const STEPS = { cancel_match: "Cancel", expire: "Close", claim: "Claim", claim_for: "Send" };

const CHECKING = "Checking your matches…";

type CallName = NonNullable<RecoveryPlan["fnName"]>;

/** The match ID in a pasted ID or an old Phase 0 invite link, or null. */
export const matchIdFrom = (text: string): string | null =>
  (/^(?:0x)?([0-9a-f]{64})$/i.exec(text.trim()) ?? /\/m\/([0-9a-f]{64})\/?$/i.exec(text.trim()))?.[1]?.toLowerCase() ?? null;

/** Amounts come from the escrow client as "1 DUSK". Players know it as $DUSK. */
const forPlayers = (words: string): string => words.replace(/(?<!\$)\bDUSK\b/g, () => "$DUSK");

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

/** The backup for when the wallet's button fails. Most people never need it, so it starts closed. */
const CommandLine = ({ children }: { children: ReactNode }) => (
  <details className="command-line">
    <summary>Use the command line instead</summary>
    <div className="stack">{children}</div>
  </details>
);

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
        <h3>{forPlayers(plan.headline)}</h3>
        {match ? <StateBadge state={match.state} /> : null}
      </div>
      <p>{forPlayers(plan.detail)}</p>
      <Long value={matchId} />
      {plan.fnName && action ? (
        <>
          <div className="row">
            {account ? (
              <button type="button" className="primary" disabled={locked || stale || !verdict?.ok} onClick={() => send(entry, action)}>
                {BUTTONS[plan.fnName]}
              </button>
            ) : stale ? null : (
              <span className="muted">Connect your wallet to do this.</span>
            )}
            {verdict && !verdict.ok ? <span className="muted">{forPlayers(verdict.reason)}</span> : null}
          </div>
          <CommandLine>
            {stale ? (
              <p className="hint">This match may have changed. Refresh before you use a command.</p>
            ) : (
              <StepCommand
                entry={entry}
                fn={plan.fnName}
                label={plan.then ? `First, ${STEPS[plan.fnName].toLowerCase()} with rusk-wallet` : `${STEPS[plan.fnName]} with rusk-wallet`}
                matchId={matchId}
                address={address}
                player={plan.beneficiary}
              />
            )}
            {plan.then && !stale ? (
              <StepCommand
                entry={entry}
                fn={plan.then}
                label={`Once that is confirmed, ${STEPS[plan.then].toLowerCase()} with rusk-wallet`}
                matchId={matchId}
                address={address}
                player={plan.beneficiary}
              />
            ) : null}
          </CommandLine>
        </>
      ) : null}
    </li>
  );
}

/** `catchingUp` is no failure: it ends by itself with the next look at the chain. */
type Staleness = Readonly<{ catchingUp: boolean }>;

/** When the chain can't be read, no new block arrives to trigger a refresh, so that counts as a failed one. */
function useStaleness(loaded: Loaded<{ readAt: bigint }>): Staleness | null {
  const { tip } = useChain();
  if (!loaded.data) return null;
  const { readAt } = loaded.data;
  const error = loaded.error ?? tip.error;
  const why = staleRecords({ readAt, height: tip.height, error });
  // The height is polled on its own, so a record can be read before its first answer, or in the block after its last one.
  // After a while in the background the records are old, and by then they are already being read again.
  return why === null ? null : { catchingUp: error === null && (loaded.loading || tip.height === null || tip.height < readAt) };
}

/** Buttons and commands are off either way. Only a real failure is worth an alarm. */
function Stale({ stale, retry }: { stale: Staleness | null; retry: () => void }) {
  if (!stale) return null;
  return stale.catchingUp ? (
    <p className="muted">Updating…</p>
  ) : (
    <Notice tone="danger" title="This list may be out of date.">
      <p>Refresh before you claim.</p>
      <button type="button" onClick={retry}>
        Refresh
      </button>
    </Notice>
  );
}

type Held = RecoverableMatches & Readonly<{ readAt: bigint; status: EscrowStatus; searchNumber: number }>;
/** `searchFailed`: the records are as new as they say, but the last search for more of them didn't get to its end. */
type Found = Loaded<Held> & Readonly<{ searchFailed: boolean; pendingDiscovery: boolean }>;
type HeldProps = Readonly<{ entry: ContractEntry; viewer: string; lookups: number; retry: () => void }>;

/**
 * The matches of one escrow that hold the viewer's money: from the start, or from where an earlier search stopped.
 *
 * The search looks at every match the escrow ever had, which can take longer than many blocks. So it runs once, and again
 * only when someone asks for it or a transaction ends. A new block just reads the matches that it found again.
 */
function useHeld({ entry, viewer, lookups }: HeldProps, after?: string): Found {
  const { clientFor, nodeUrl, revision, tip } = useChain();
  const client = clientFor(entry);
  const subject = `${entry.id}:${viewer}:${nodeUrl}`;
  const searches = useRef(0);
  const search = useLive(
    async () => ({ ...(await client.matchesWithFunds(viewer, after)), number: ++searches.current }),
    subject,
    // A new match can move the place where the search before this one stops. This list stays up while it is read again.
    after ?? "",
    // Someone who asks again during a search doesn't lose what it has done so far. Another one follows it.
    `${revision}:${lookups}`
  );
  const list = search.data;
  /** Whose matches have been readable before. */
  const readable = useRef<string | null>(null);
  const records = useLive(
    list
      ? async () => {
          // The height comes right before the status and match reads, so each record is at least as new as `readAt`.
          const readAt = await client.readHeight();
          const [status, all] = await Promise.all([client.readStatus(), readRecoverableMatches(client, list.ids)]);
          const unread = all.filter(({ error }) => error !== null);
          // When none of them can be read any more, that says nothing new about them. The last records stay up, marked as old.
          if (all.length > 0 && unread.length === all.length && readable.current === subject) throw new Error(unread[0]?.error ?? "");
          if (unread.length < all.length) readable.current = subject;
          // One that was paid out since the search holds nothing for the viewer any more.
          const matches = all.filter(({ match }) => match === null || heldFor(match, viewer) > 0n);
          return { readAt, status, matches, truncated: list.truncated, nextCursor: list.nextCursor, searchNumber: list.number };
        }
      : null,
    subject,
    `${list?.number}:${revision}`,
    `${lookups}:${tip.height}`
  );
  const pendingDiscovery = list !== null && list.ids.length > 0 && records.data?.searchNumber !== list.number;
  return { ...records, error: list ? records.error : search.error, searchFailed: search.error !== null, pendingDiscovery };
}

/** What one search found, then the search behind it once someone asks for that. `earlier` counts the matches above. */
function HeldList({ found, earlier, ...props }: HeldProps & { found: Found; earlier: number }) {
  const { entry, viewer, retry } = props;
  const [more, setMore] = useState(false);
  const stale = useStaleness(found);
  const { data, searchFailed, pendingDiscovery } = found;
  if (!data || (searchFailed && data.matches.length === 0 && !data.truncated && data.nextCursor === null)) {
    return found.error || searchFailed ? (
      <Notice tone="danger" title="Couldn't load these matches.">
        <p>You may still have $DUSK to claim. Try again.</p>
        <button type="button" onClick={retry}>
          Try again
        </button>
      </Notice>
    ) : (
      <p className="muted">{CHECKING}</p>
    );
  }
  const { matches, truncated, nextCursor } = data;
  const total = earlier + matches.length;
  return (
    <>
      <Stale stale={stale} retry={retry} />
      {searchFailed && stale === null ? (
        <Notice tone="warning" title="Couldn't look for other matches.">
          <p>You can still claim the ones below. Refresh to look again.</p>
          <button type="button" onClick={retry}>
            Refresh
          </button>
        </Notice>
      ) : null}
      {matches.length === 0 && !truncated && stale === null ? (
        <p className="muted">
          {pendingDiscovery ? CHECKING : total ? "That's all. Nothing more to claim for this wallet." : "Nothing to claim for this wallet."}
        </p>
      ) : null}
      {truncated && nextCursor === null ? (
        <Notice tone="warning" title="There may be more matches.">
          <p>If one is missing, find it by its ID under Advanced.</p>
        </Notice>
      ) : null}
      {matches.length ? (
        <ul className="cards">
          {matches.map(({ matchId, match, error }) =>
            error ? (
              <li key={matchId} className="recover-card">
                <Long value={matchId} />
                <p className="error-text">Couldn't load this match. Try again in a minute.</p>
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
      ) : null}
      {nextCursor === null ? null : more ? (
        <MoreHeld {...props} after={nextCursor} earlier={total} />
      ) : (
        <Notice tone="warning" title="There may be more matches.">
          <p>Load more, or find one by its ID under Advanced.</p>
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
    <div ref={box} className="stack" tabIndex={-1} role="group" aria-label={`${props.entry.label}, continued`}>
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
        {found.data?.status.paused ? <Badge tone="warning">Paused</Badge> : null}
      </div>
      <HeldList key={`${viewer}:${nodeUrl}`} {...props} found={found} earlier={0} />
    </section>
  );
}

/** What one escrow says about a match ID. `found` also stands for an escrow that couldn't be read, which says so itself. */
type Answer = "pending" | "absent" | "found";

/** One match ID in one escrow, read on its own, so an escrow that is slow or hangs can't hold back what another one says. */
function OneContractLookup(props: {
  entry: ContractEntry;
  matchId: string;
  viewer: string | null;
  lookups: number;
  retry: () => void;
  onAnswer: (id: ContractEntry["id"], answer: Answer) => void;
}) {
  const { entry, matchId, viewer, lookups, retry, onAnswer } = props;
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
  const answer: Answer = !data && found.loading ? "pending" : data !== null && data.match === null && failed === null && stale === null ? "absent" : "found";
  useEffect(() => onAnswer(entry.id, answer), [onAnswer, entry.id, answer]);
  return (
    <>
      <Stale stale={stale} retry={retry} />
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
        <Notice tone="danger" title={`Couldn't check ${entry.label.toLowerCase()}.`}>
          <p>Your match may still be there. Try again.</p>
          <button type="button" onClick={retry}>
            Try again
          </button>
          <CommandLine>
            <p className="hint">Each command works only when the match is in the right state.</p>
            {(["cancel_match", "expire", "claim"] as const).map((fn) => (
              <StepCommand key={fn} entry={entry} fn={fn} label={STEPS[fn]} matchId={matchId} address={viewer} player={null} />
            ))}
          </CommandLine>
        </Notice>
      ) : null}
    </>
  );
}

/** Looks for one match ID in every escrow. Give it a new `key` for another match or node, so no old answer counts. */
function OneMatch(props: { matchId: string; viewer: string | null; lookups: number; retry: () => void }) {
  const { registry } = useChain();
  const [answers, setAnswers] = useState<Readonly<Record<string, Answer>>>({});
  const onAnswer = useCallback((id: string, now: Answer) => setAnswers((old) => (old[id] === now ? old : { ...old, [id]: now })), []);
  const said = registry.contracts.map((entry) => answers[entry.id] ?? "pending");
  return (
    <>
      {said.includes("pending") ? <p className="muted">{CHECKING}</p> : null}
      {/* Only once every escrow has answered. One that is still being read, or couldn't be, may have the match. */}
      {said.every((answer) => answer === "absent") ? <p>No match with this ID. Check it and try again.</p> : null}
      {registry.contracts.map((entry) => (
        <OneContractLookup key={entry.id} entry={entry} {...props} onAnswer={onAnswer} />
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
        hint={tip.error ? `Not connected. ${tip.error}` : tip.facts ? `Connected · version ${tip.facts.version}` : "If this node is down, use any other testnet node."}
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
  const { data, error } = useLoad(() => clientFor(entry).readStatus(), `${entry.id}:${nodeUrl}`, "");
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
      {error ? <p className="error-text">{error}</p> : null}
    </li>
  );
}

/** One match, the connection and the contracts: for whoever wants to look closer, and for when something is broken. */
function Advanced({ viewer }: { viewer: string | null }) {
  const { registry, nodeUrl } = useChain();
  const [text, setText] = useState("");
  const [matchId, setMatchId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Counted apart from the lists above, which needn't be searched again for one match.
  const [lookups, setLookups] = useState(0);
  const retry = (): void => setLookups((n) => n + 1);
  const lookUp = (event: FormEvent): void => {
    event.preventDefault();
    const id = matchIdFrom(text);
    setMatchId(id);
    setError(id ? null : "Paste the whole match ID. It has 64 characters.");
    retry();
  };
  return (
    <details className="advanced">
      <summary>Advanced</summary>
      <div className="advanced-body">
        <p className="muted">This page works even when Dusk.Chess is offline.</p>
        <section>
          <h2>Can't find your match?</h2>
          <form onSubmit={lookUp} className="stack">
            <Field label="Match ID" error={error} hint="Copy the match ID from the game page. Open Match details, or the Verified or Checked locally button after the game.">
              {(ids) => <input {...ids} className="mono" value={text} spellCheck={false} autoComplete="off" onChange={(e) => setText(e.target.value)} />}
            </Field>
            <button type="submit">Look up</button>
          </form>
          {matchId ? <OneMatch key={`${matchId}:${nodeUrl}`} matchId={matchId} viewer={viewer} lookups={lookups} retry={retry} /> : null}
        </section>
        <section>
          <h2>Connection</h2>
          <NodeForm />
        </section>
        <section>
          <h2>Contracts</h2>
          <ul className="contracts">
            {registry.contracts.map((entry) => (
              <ContractFacts key={entry.id} entry={entry} />
            ))}
          </ul>
          {registry.problems.length ? (
            <Notice tone="neutral" title="Current matches aren't available on this page">
              {registry.problems.map((problem) => (
                <p key={problem}>{problem}</p>
              ))}
            </Notice>
          ) : null}
        </section>
      </div>
    </details>
  );
}

export function Recover() {
  const { account, registry, tip } = useChain();
  useBlocks();
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [lookups, setLookups] = useState(0);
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

  return (
    <div className="recover">
      <section>
        <h1>Get your $DUSK back</h1>
        <p className="lead">If a match stopped early or didn't pay out, claim your entry or prize here.</p>
        {account ? null : <WalletButton />}
        <form onSubmit={lookUp} className="stack">
          <Field
            label="Public wallet address"
            error={accountError}
            hint={
              account && !asked
                ? "Showing your connected wallet. Paste another address to check that one."
                : "Connect the wallet you played with, or paste its public address."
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
          {/* One main action at a time: until there is an address to look up, that is the wallet. */}
          <button type="submit" className={account || typed.trim() ? "primary" : undefined}>
            Find my matches
          </button>
        </form>
      </section>
      {tip.error ? (
        <Notice tone="danger" title="Can't check your matches right now.">
          <p>Try again in a minute, or switch connection under Advanced.</p>
        </Notice>
      ) : null}
      {viewer
        ? registry.contracts.map((entry) => <ContractSection key={entry.id} entry={entry} viewer={viewer} lookups={lookups} retry={retry} />)
        : null}
      <Advanced viewer={viewer} />
    </div>
  );
}
