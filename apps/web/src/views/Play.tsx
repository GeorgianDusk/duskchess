/** Your own game, from the ready-check to the payout. */
import type { TxState } from "@duskchess/escrow-client";
import type { Color, EscrowView, MatchEnd, MatchView } from "@duskchess/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Board } from "../board/Board";
import { FlipButton } from "../board/FlipButton";
import { MoveInput } from "../board/MoveInput";
import { other, Replay, squaresOfUci, title, uciOf, type BoardMove } from "../board/position";
import { useChain } from "../chain/context";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/icons";
import { Link } from "../components/Link";
import { TxPanel } from "../components/TxPanel";
import { Badge, Notice, Steady } from "../components/ui";
import { Clock, ClockAlerts, firstMoveSince, FirstMoveTimer } from "../game/clocks";
import { MoveList } from "../game/MoveList";
import { outcomeOf, type OutcomeView } from "../game/outcome";
import { Result } from "../game/Result";
import { useAction } from "../lib/action";
import { useVictory } from "../lib/delight";
import { stakeText, TIME_NAMES } from "../lib/format";
import { useTicking } from "../lib/hooks";
import { errorText } from "../server/connection";
import { useConnection, useMatch, useServer } from "../server/context";
import type { MatchState } from "../server/state";
import { stageOf } from "../staked/deposit";
import { StakedPanel } from "../staked/StakedPanel";
import { rememberAgreement } from "../staked/terms";

const hasEnd = (view: MatchView): view is MatchView & { end: MatchEnd } => view.end !== null;
const hasEscrow = (view: MatchView): view is MatchView & { escrow: EscrowView } => view.escrow !== null;

/** Longest a ready-check may take. This computer's clock may be a little off, but it never shows more. */
const READY_S = 60;

function Player({ match, color, winner }: { match: MatchState; color: Color; winner: boolean }) {
  const { view, clocksAt } = match;
  const { clocks } = view;
  const firstMove = firstMoveSince(match);
  const you = view.you === color;
  const turn = view.phase === "LIVE" && (view.ply % 2 === 0 ? "white" : "black") === color;
  return (
    <div className={`player${turn ? " turn" : ""}${winner ? " winner" : ""}`}>
      <span className={`side ${color}`} aria-hidden="true" />
      <Avatar avatar={color === "white" ? view.whiteAvatar : view.blackAvatar} handle={view[color]} />
      <span className="player-text">
        <span className="name">
          {view[color]} {you ? <span className="muted">(you)</span> : null}
        </span>
        {winner ? (
          <span className="crown">
            <Icon name="crown" />
            Winner
          </span>
        ) : null}
        {!you && view.phase === "LIVE" && !view.opponentOnline ? <Badge tone="warning">Away</Badge> : null}
        {turn && firstMove !== null ? <FirstMoveTimer since={firstMove} /> : null}
      </span>
      <span className="readout" aria-hidden="true" />
      <Clock color={color} ms={clocks[color]} since={clocks.running === color ? clocksAt : null} />
    </div>
  );
}

/** Only the number, so the buttons beside it aren't drawn again while someone aims at them. */
function ReadyCountdown({ deadline }: { deadline: number | null }) {
  const left = useTicking(() => (deadline === null ? 0 : Math.min(READY_S, Math.max(0, Math.ceil((deadline - Date.now()) / 1_000)))), 200);
  return (
    <p className="countdown num" aria-hidden="true">
      {left}
    </p>
  );
}

function ReadyCheck({ view }: { view: MatchView }) {
  const connection = useConnection();
  const { readyChecks } = useServer();
  const action = useAction();
  // The view still has it after a reload, when the message that began the ready-check is gone.
  const stakeLux = view.readyStakeLux ?? readyChecks[view.matchId]?.stakeLux ?? null;
  const ready = view.ready[view.you];
  const answer = (yes: boolean): void =>
    action.run(async () => {
      if (yes && stakeLux !== null) rememberAgreement(view.matchId, stakeLux);
      await connection.request("match.ready_check", { matchId: view.matchId, ready: yes });
    });
  return (
    <section className="ready" role="group" aria-label="Ready check">
      <ReadyCountdown deadline={view.readyDeadline} />
      <h2>{ready ? `Waiting for ${view[other(view.you)]}` : "Are you ready?"}</h2>
      <p>
        {stakeLux === null ? "The server hasn’t said what the entry is, so you can’t agree to it yet. " : `${view.time}, ${stakeText(stakeLux)} entry each. `}
        You both say yes before the time runs out. Nothing is paid yet.
      </p>
      {ready ? null : (
        <div className="row">
          <button type="button" className="primary" autoFocus disabled={action.busy || stakeLux === null} onClick={() => answer(true)}>
            I’m ready
          </button>
          <button type="button" disabled={action.busy} onClick={() => answer(false)}>
            Not now
          </button>
        </div>
      )}
      {action.error ? (
        <p className="error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </section>
  );
}

function Controls({ match, onFlip }: { match: MatchState; onFlip: () => void }) {
  const { view } = match;
  const connection = useConnection();
  const { link } = useServer();
  const action = useAction();
  const [resigning, setResigning] = useState(false);
  const off = action.busy || link !== "online" || view.pausedByServer;
  const draw = (what: "offer" | "accept" | "decline"): void =>
    action.run(() => connection.request("match.draw_offer", { matchId: view.matchId, action: what }));
  const theirs = view.drawOffer === other(view.you);
  return (
    <div className="controls stack">
      {theirs ? (
        <div className="offer" role="alert">
          <p>{view[other(view.you)]} offers a draw.</p>
          <div className="row">
            <button type="button" className="primary" disabled={off} onClick={() => draw("accept")}>
              Accept draw
            </button>
            <button type="button" disabled={off} onClick={() => draw("decline")}>
              Decline
            </button>
          </div>
        </div>
      ) : null}
      {/* Above the buttons, which stay where they are when it appears. */}
      <p className="hint" aria-live="polite">
        {match.draw === "declined" ? "The draw offer was declined." : match.draw === "lapsed" ? "The draw offer lapsed with the next move." : ""}
      </p>
      <div
        className="row"
        onKeyDown={(event) => {
          if (event.key === "Escape") setResigning(false);
        }}
      >
        {resigning ? (
          <>
            <button
              type="button"
              className="danger"
              disabled={off}
              onClick={() => action.run(() => connection.request("match.resign", { matchId: view.matchId }))}
            >
              Yes, resign
            </button>
            {/* It takes the place of "Resign" and its focus, so neither a double click nor a second Enter gives the game up. */}
            <button type="button" onClick={() => setResigning(false)}>
              Keep playing
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={off || view.drawOffer !== null} onClick={() => draw("offer")}>
              <Icon name="draw" />
              <Steady or="Draw offered">{view.drawOffer === view.you ? "Draw offered" : "Offer draw"}</Steady>
            </button>
            <button type="button" disabled={off} onClick={() => setResigning(true)}>
              <Icon name="flag" />
              Resign
            </button>
            <FlipButton onFlip={onFlip} />
          </>
        )}
      </div>
      {action.error ? (
        <p className="error-text" role="alert">
          {action.error}
        </p>
      ) : null}
    </div>
  );
}

function statusOf(match: MatchState, myTurn: boolean): string {
  const { view, pending } = match;
  switch (view.phase) {
    case "READY_CHECK":
      return "Ready check";
    case "FUNDING":
      return "Both entries go in before the first move";
    case "ABORTED":
      return "This game was called off";
    default:
      if (view.pausedByServer) return "Server restarting — clocks paused";
      return pending ? "Sending your move" : myTurn ? "Your move" : `${title(other(view.you))} to move`;
  }
}

const MARKS = { won: "trophy", lost: "flag", even: "draw" } as const;

/** What is going on, and after the game what came of it. One element for both, so a screen reader hears the result. */
function Headline({ status, outcome }: { status: string; outcome: OutcomeView | null }) {
  const victory = useVictory(outcome?.tone === "won" ? "won" : null);
  return (
    <div ref={victory} className={outcome ? `outcome ${outcome.tone}` : "headline"}>
      {outcome ? (
        <span className="outcome-mark">
          <Icon name={MARKS[outcome.tone]} />
        </span>
      ) : null}
      <p className="status" role="status">
        {outcome ? (
          <>
            <strong>{outcome.headline}</strong> <span>{outcome.how}</span>
          </>
        ) : (
          status
        )}
      </p>
      {outcome?.pill ? <p className="pill num">{outcome.pill}</p> : null}
      {outcome?.note ? <p className="outcome-note">{outcome.note}</p> : null}
    </div>
  );
}

function Game({ match }: { match: MatchState }) {
  const connection = useConnection();
  const { link } = useServer();
  const { tx } = useChain();
  const { view, pending } = match;
  const replay = useRef(new Replay());
  const [flipped, setFlipped] = useState(false);
  const flip = (): void => setFlipped((now) => !now);

  // A move shows at once. If the server refuses it, `pending` goes away and the board steps back.
  const pendingUci = pending?.uci;
  const position = useMemo(
    () => replay.current.to(view.startFen, [...view.moves.map((move) => move.uci), ...(pendingUci ? [pendingUci] : [])]),
    [view.startFen, view.moves, pendingUci]
  );
  // By its text, because every message from the server brings a new list with the same moves.
  const lastUci = pendingUci ?? view.moves.at(-1)?.uci;
  const last = useMemo(() => (lastUci ? squaresOfUci(lastUci) : null), [lastUci]);
  const live = view.phase === "LIVE";
  const myTurn = live && !pending && (view.ply % 2 === 0) === (view.you === "white");
  const mayMove = myTurn && !view.pausedByServer;
  const outcome = hasEnd(view) ? outcomeOf(view) : null;
  const status = outcome ? `${outcome.headline} ${outcome.how}`.trim() : statusOf(match, myTurn);
  const { matchId } = view;
  // The same function every time, so nothing but a change of the position draws the board again.
  const play = useCallback((move: BoardMove): void => connection.move(matchId, uciOf(move)), [connection, matchId]);

  useEffect(() => {
    document.title = `${live && myTurn ? "● " : ""}${status} · Dusk.Chess`;
  }, [status, live, myTurn]);

  const opponent = other(view.you);
  const bottom = flipped ? opponent : view.you;
  const bar = (color: Color) => <Player match={match} color={color} winner={outcome?.winner === color} />;
  return (
    <div className={`game${live || view.end ? "" : " before"}`}>
      <h1 className="sr">
        {view.white} against {view.black}, {view.time} {TIME_NAMES[view.time]}
      </h1>
      <div className="game-board">
        {bar(other(bottom))}
        <Board
          fen={position.fen}
          orientation={bottom}
          movable={mayMove ? view.you : null}
          lastMove={last}
          announcement={position.said}
          onMove={play}
        />
        {bar(bottom)}
        <ClockAlerts match={match} you={view.you} />
      </div>
      <div className="game-side">
        <Headline status={status} outcome={outcome} />
        {live && link !== "online" ? (
          <Notice tone="warning" title="Connection lost. Reconnecting.">
            <p>Your clock may still be running. A move you make now is sent as soon as you’re back.</p>
          </Notice>
        ) : null}
        {live && view.pausedByServer ? (
          <Notice tone="warning" title="Server restarting — clocks paused">
            <p>The game goes on from the last move once you’re both back. Neither of you loses time.</p>
          </Notice>
        ) : null}
        {live && !view.opponentOnline && !view.pausedByServer ? (
          <Notice tone="neutral" title={`${view[opponent]} lost the connection`}>
            <p>If they stay away for 45 seconds, you win.</p>
          </Notice>
        ) : null}
        {match.moveError ? (
          <p className="error-text" role="alert">
            {errorText(match.moveError)}
          </p>
        ) : null}
        {view.phase === "READY_CHECK" ? <ReadyCheck view={view} /> : null}
        {hasEscrow(view) ? <StakedPanel view={view} /> : null}
        {tx && saidByStake(tx.state, view) ? null : <TxPanel plain />}
        {view.phase === "ABORTED" && !view.escrow ? <p>Someone wasn’t ready, or the seat was given up. Nothing was signed or paid.</p> : null}
        {live || view.end ? <MoveList moves={view.moves} over={view.end !== null} /> : null}
        {live ? (
          <>
            <Controls match={match} onFlip={flip} />
            <MoveInput fen={position.fen} disabled={!mayMove} onMove={play} />
          </>
        ) : null}
        {view.end || view.phase === "ABORTED" ? (
          <div className="row after">
            <Link to={{ name: "home" }} className="button primary">
              Back to lobby
            </Link>
            {view.end ? <FlipButton onFlip={flip} /> : null}
          </div>
        ) : null}
        {hasEnd(view) ? <Result view={view} /> : null}
      </div>
    </div>
  );
}

/** A deposit that goes as it should is told by the stake panel. Anything that needs a decision gets the full panel. */
function saidByStake(state: TxState, view: MatchView): boolean {
  const { fn } = state.action;
  if (!view.escrow || (fn !== "create_match" && fn !== "join_match") || state.action.matchId !== view.escrow.escrowMatchId) return false;
  if (state.phase === "following" && state.progress.stage === "in_block") return stageOf(state) === "included";
  return ["signing", "following", "final"].includes(state.phase);
}

export function Play({ matchId }: { matchId: string }) {
  const match = useMatch(matchId);
  const connection = useConnection();
  const { refused, link, summons } = useServer();
  useEffect(() => {
    if (summons === matchId) connection.arrived();
  }, [connection, summons, matchId]);
  if (match) return <Game match={match} />;
  const why = refused[`play:${matchId}`];
  if (why) {
    return (
      <section className="narrow">
        <h1>{why === "NOT_YOURS" ? "You aren’t playing in this game" : "This game doesn’t exist"}</h1>
        <p>{why === "NOT_YOURS" ? "You can still watch it, a little behind the players." : "The link may be incomplete."}</p>
        <div className="row">
          {why === "NOT_YOURS" ? (
            <Link to={{ name: "watch", matchId }} className="button primary">
              Watch the game
            </Link>
          ) : null}
          <Link to={{ name: "home" }}>Back to lobby</Link>
        </div>
      </section>
    );
  }
  return (
    <section className="narrow">
      <h1>{link === "online" ? "Loading your game" : "Connecting to the game server"}</h1>
      <p className="muted">This normally takes a second.</p>
    </section>
  );
}
