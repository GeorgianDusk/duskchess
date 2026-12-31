/** The front page (§3.7): play now, then open tables and games to watch. It never pretends. */
import type { LiveCard, SeekCard } from "@duskchess/protocol";
import { useEffect, useRef, useState } from "react";
import { MiniBoard } from "../board/MiniBoard";
import { PracticeBoard } from "../board/PracticeBoard";
import { Named } from "../components/Avatar";
import { Link } from "../components/Link";
import { Tabs } from "../components/Tabs";
import { Badge } from "../components/ui";
import { useAction } from "../lib/action";
import { joinerSide, minutesLeft, potText, sideText, stakeText, TIME_NAMES, timeInWords } from "../lib/format";
import { useTicking } from "../lib/hooks";
import { useConnection, useServer } from "../server/context";
import { isOwn, isPrivate, myTable, type ServerState } from "../server/state";
import { agreeTo } from "../staked/terms";
import { WalletGate } from "../staked/WalletGate";
import { CreateTable } from "./lobby/CreateTable";
import { MyTable } from "./lobby/MyTable";

type Join = { online: boolean; busy: boolean; join: (seekId: string) => void };

const ClosesIn = ({ seek }: { seek: SeekCard }) => (
  <span className="left muted">closes in {useTicking(() => minutesLeft(seek, Date.now()), 1_000)} min</span>
);

function Table({ seek, isMine, online, busy, join }: { seek: SeekCard; isMine: boolean } & Join) {
  const [asking, setAsking] = useState(false);
  const staked = seek.kind === "STAKED";
  const side = joinerSide(seek.side);
  const entry = staked ? `${stakeText(seek.stakeLux)} entry` : null;
  const button = (
    <button
      type="button"
      className="primary"
      aria-label={`Join ${seek.handle}, ${timeInWords(seek.time)}${entry ? `, ${entry}` : ""}`}
      disabled={!online || busy}
      onClick={() => (staked && !asking ? setAsking(true) : join(seek.seekId))}
    >
      {staked ? `Join · ${stakeText(seek.stakeLux)}` : "Join"}
    </button>
  );
  return (
    <li className={[isMine && "mine", staked && "for-dusk"].filter(Boolean).join(" ") || undefined}>
      <span className="time num" title={timeInWords(seek.time)}>
        {seek.time}
      </span>
      <span className={`side ${side}`} aria-hidden="true" />
      <span className="who">
        <span className="who-head">
          <Named avatar={seek.avatar} handle={seek.handle}>
            {isMine ? "Your table" : seek.handle}
          </Named>
          {entry ? <Badge tone="accent">{entry}</Badge> : null}
        </span>
        <span className="muted">
          {TIME_NAMES[seek.time]} · {isMine ? (seek.side === "random" ? "Random colours" : `You play ${seek.side}`) : sideText(side)}
          {staked ? ` · ${potText(seek.stakeLux)} prize` : " · Free"}
        </span>
      </span>
      <span className="seat">
        <ClosesIn seek={seek} />
        {isMine ? <Badge tone="accent">Waiting</Badge> : asking ? null : button}
      </span>
      {asking && !isMine ? <WalletGate>{button}</WalletGate> : null}
    </li>
  );
}

function LiveGame({ game }: { game: LiveCard }) {
  return (
    <li>
      <MiniBoard fen={game.fen} label={`Position in ${game.white} against ${game.black}`} />
      <div>
        <p>
          <Named avatar={game.whiteAvatar} handle={game.white} /> <span className="muted">against</span>{" "}
          <Named avatar={game.blackAvatar} handle={game.black} />
        </p>
        <p className="muted">
          <span className="num">{game.time}</span> · {game.kind === "STAKED" ? "$DUSK game" : "Casual"} · <span>{game.delaySeconds}s delay</span>
        </p>
      </div>
      <Link to={{ name: "watch", matchId: game.matchId }} className="button small" aria-label={`Watch ${game.white} against ${game.black}`}>
        Watch
      </Link>
    </li>
  );
}

/** The game this visitor is still in, if they came back to the lobby in the middle of it. */
const unfinished = (state: ServerState): string | null =>
  Object.values(state.matches).find(({ view }) => view.phase !== "ENDED" && view.phase !== "ABORTED")?.view.matchId ?? null;

type View = "tables" | "live";

export function Lobby() {
  const connection = useConnection();
  const state = useServer();
  const { lobby, link } = state;
  const action = useAction();
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<View>("tables");
  const tableRef = useRef<HTMLDivElement>(null);
  const playNow = useRef<HTMLButtonElement>(null);
  useEffect(() => connection.openLobby(), [connection]);

  const online = link === "online" && lobby !== null;
  const own = myTable(state);
  const seeks = lobby?.seeks.filter((seek) => !isPrivate(state, seek)) ?? [];
  const live = lobby?.live ?? [];
  const others = seeks.filter((seek) => !isOwn(state, seek));
  const current = unfinished(state);
  const join = (seekId: string): void =>
    action.run(() => agreeTo(seeks.find((seek) => seek.seekId === seekId)?.stakeLux ?? "0", () => connection.request("seek.join", { seekId })));
  const joining: Join = { online, busy: action.busy, join };

  useEffect(() => {
    if (own) tableRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [own?.seekId]);

  const tables = (
    <div className={link === "online" ? "tables-view" : "tables-view stale"}>
      {link === "online" ? null : (
        <p className="reconnecting" role="status">
          {lobby ? "Reconnecting. This list may be out of date." : "Connecting to the game server…"}
        </p>
      )}
      {seeks.length ? (
        <ul className="tables">
          {seeks.map((seek) => (
            <Table key={seek.seekId} seek={seek} isMine={isOwn(state, seek)} {...joining} />
          ))}
        </ul>
      ) : null}
      {lobby && !others.length ? (
        <p className="empty">
          {own
            ? "Nobody else is waiting. You can move pieces on the practice board until someone sits down."
            : "Nobody is waiting right now. Click Play now to open a table, with a link to send to a friend."}
        </p>
      ) : null}
    </div>
  );
  const games = (
    <>
      {live.length ? (
        <ul className="live-games">
          {live.map((game) => (
            <LiveGame key={game.matchId} game={game} />
          ))}
        </ul>
      ) : (
        <p className="empty">{lobby ? "No game is being played right now." : "Connecting to the game server…"}</p>
      )}
      {live.length ? <p className="hint">Shown a little late, so nobody can pass moves to a player.</p> : null}
    </>
  );

  return (
    <div className="lobby">
      <div className="lobby-main">
        <section className={own ? "hero compact" : "hero"}>
          <div>
            <h1>
              Play Chess <span>for $DUSK</span>
            </h1>
            {own ? null : <p className="lead">Play casual games free, or challenge friends 1v1 for $DUSK prizes.</p>}
          </div>
          {current ? (
            <Link to={{ name: "play", matchId: current }} className="button primary play-now">
              Go back to your game
            </Link>
          ) : (
            <button
              ref={playNow}
              type="button"
              className="primary play-now"
              aria-haspopup="dialog"
              aria-expanded={creating}
              onClick={() => setCreating((open) => !open)}
            >
              Play now
            </button>
          )}
          {action.error ? (
            <p className="error-text" role="alert">
              {action.error}
            </p>
          ) : null}
          {creating && !current ? (
            <CreateTable
              anchor={playNow}
              align={own ? "end" : "start"}
              onClose={(by) => {
                setCreating(false);
                // Whoever clicked something else is already there.
                if (by !== "outside") playNow.current?.focus({ preventScroll: true });
              }}
            />
          ) : null}
          {/* What stands behind it is up to the theme, and drawn by the styles alone. */}
          <span className="hero-art" aria-hidden="true" />
          {/* Over the moon in one of the pictures. It answers a click and says nothing to a screen reader or a keyboard. */}
          <span className="moon" aria-hidden="true" />
        </section>

        {own ? (
          <div ref={tableRef}>
            <MyTable seek={own} />
          </div>
        ) : null}

        <Tabs
          label="Lobby"
          className="card lobby-tabs"
          value={view}
          onChange={setView}
          tabs={[
            { id: "tables", label: "Open tables", count: seeks.length, panel: tables },
            { id: "live", label: "Live games", count: live.length, panel: games },
          ]}
        />
      </div>

      <section className="lobby-board" aria-label="Practice board">
        <PracticeBoard />
      </section>
    </div>
  );
}
