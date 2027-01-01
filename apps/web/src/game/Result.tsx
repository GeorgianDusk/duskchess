/** After the game, in one row: the PGN, a report, and the proof that this browser replayed the game itself. */
import type { MatchEnd, MatchView } from "@duskchess/protocol";
import { useRef, useState } from "react";
import { Icon } from "../components/icons";
import { Badge, Long, Notice, Steady } from "../components/ui";
import { useAction } from "../lib/action";
import { useDismiss, useFloating } from "../lib/floating";
import { useLoad } from "../lib/hooks";
import { appRoot } from "../lib/route";
import { useConnection } from "../server/context";
import { checkRecord, download, pgnOf } from "../staked/record";
import { MatchFacts, useHashOnChain } from "../staked/StakedPanel";

type Ended = MatchView & { end: MatchEnd };

function useRecord(view: Ended) {
  const { api } = useConnection();
  const loaded = useLoad(async () => checkRecord(await api.record(view.matchId), view), view.matchId, view.end.gameHash);
  const onChain = useHashOnChain(view);
  const check = loaded.data;
  const staked = view.escrow !== null;
  const differs = check?.ok === true && onChain.hash !== null && onChain.hash !== check.gameHash;
  const chainPending = check?.ok === true && staked && onChain.hash === null;
  const state: "checking" | "unread" | "local" | "chain_unread" | "verified" | "bad" = check
    ? !check.ok || differs
      ? "bad"
      : chainPending
        ? onChain.loading
          ? "checking"
          : onChain.error !== null
            ? "chain_unread"
            : "local"
        : "verified"
    : loaded.error
      ? "unread"
      : "checking";
  return { check, onChain, state, error: loaded.error, differs };
}

const SUMMARY = {
  checking: { text: "Checking…", tone: "neutral", icon: "reset" },
  unread: { text: "Not checked", tone: "warning", icon: "alert" },
  local: { text: "Checked locally", tone: "neutral", icon: "check" },
  chain_unread: { text: "Checked locally", tone: "warning", icon: "alert" },
  verified: { text: "Verified", tone: "success", icon: "check" },
  bad: { text: "Not verified", tone: "danger", icon: "alert" },
} as const;

function Report({ matchId }: { matchId: string }) {
  const { api } = useConnection();
  const action = useAction();
  const [sent, setSent] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="small"
        title="Report this game"
        disabled={action.busy || sent !== null}
        onClick={() =>
          action.run(async () => {
            const { counted } = await api.report(matchId);
            setSent(counted ? "Reported. A person looks at it if the fair-play check flags the game." : "You already reported this game.");
          })
        }
      >
        <Icon name="flag" />
        <Steady or="Reported">{sent ? "Reported" : "Report"}</Steady>
      </button>
      <span className={sent ? "sr" : "error-text"} role="status">
        {sent ?? action.error}
      </span>
    </>
  );
}

export function Result({ view }: { view: Ended }) {
  const { check, onChain, state, error, differs } = useRecord(view);
  const { text, tone, icon } = SUMMARY[state];
  const staked = view.escrow !== null;
  const good = check?.ok ? check : null;
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDetailsElement>(null);
  const toggle = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useFloating(open, toggle, body, "end");
  useDismiss(open, () => [drawer.current], (by) => {
    setOpen(false);
    if (by === "escape") toggle.current?.focus({ preventScroll: true });
  });
  const name = good ? `dusk-chess-${new Date(good.record.startedAtMs).toISOString().slice(0, 10)}-${view.matchId.slice(0, 8)}` : "";
  return (
    <section className="utility" aria-label="Game record">
      {/* Bad news isn't left inside a closed drawer. */}
      {state === "bad" ? (
        <Notice tone="danger" title={differs ? "The game record differs from the payout record" : "Record doesn’t check out"}>
          <p>{check?.ok === false ? check.why : "Keep both files and don’t rely on this result."}</p>
        </Notice>
      ) : null}
      {check?.ok === false ? null : (
        <button
          type="button"
          className="small"
          aria-label="Download PGN"
          title="Download PGN"
          disabled={!good}
          onClick={() => good && download(`${name}.pgn`, pgnOf(good.record, view, appRoot().origin), "application/x-chess-pgn")}
        >
          <Icon name="download" />
          PGN
        </button>
      )}
      {view.kind === "STAKED" ? <Report matchId={view.matchId} /> : null}
      {/* It opens here and not by itself, so that its body is in its place before anyone sees it. */}
      <details ref={drawer} className={`verified ${tone}`} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary
          ref={toggle}
          onClick={(event) => {
            event.preventDefault();
            setOpen(!open);
          }}
        >
          <Icon name={icon} />
          {text}
        </summary>
        <div ref={body} className="verified-body floating">
          {good ? (
            <>
              <p>Every move and clock was replayed in your browser and matched.</p>
              {!staked ? (
                <Badge tone="success">Record matches its hash</Badge>
              ) : onChain.hash === good.gameHash ? (
                <Badge tone="success">Record matches the hash on chain</Badge>
              ) : differs ? (
                <Badge tone="danger">Record differs from the hash on chain</Badge>
              ) : onChain.loading ? (
                <Badge tone="neutral">Comparing it with the hash on chain…</Badge>
              ) : (
                <Badge tone={onChain.error ? "warning" : "neutral"}>
                  {onChain.error ? "The chain can’t be read right now" : "Its hash isn’t on chain yet"}
                </Badge>
              )}
              {view.escrow ? (
                <MatchFacts escrow={view.escrow}>
                  <GameHash value={good.gameHash} />
                </MatchFacts>
              ) : (
                <dl className="facts">
                  <GameHash value={good.gameHash} />
                </dl>
              )}
              <button type="button" className="quiet" onClick={() => download(`${name}.bin`, good.bytes, "application/octet-stream")}>
                <Icon name="download" />
                Download raw record (.bin)
              </button>
            </>
          ) : (
            <p>
              {check?.ok === false
                ? check.why
                : error
                  ? `The game record couldn’t be loaded. ${error}`
                  : "Replaying every move and clock in your browser…"}
            </p>
          )}
        </div>
      </details>
    </section>
  );
}

const GameHash = ({ value }: { value: string }) => (
  <div>
    <dt>Game hash</dt>
    <dd>
      <Long value={value} />
    </dd>
  </div>
);
