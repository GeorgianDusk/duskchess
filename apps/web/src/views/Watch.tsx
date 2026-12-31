/** Someone else's game, 30 or 60 seconds behind. Read-only, and it says so. */
import type { Color, LiveCard } from "@duskchess/protocol";
import { Chess } from "chess.js";
import { useEffect, useMemo, useState } from "react";
import { Board } from "../board/Board";
import { FlipButton } from "../board/FlipButton";
import { colorName, other, PIECE_NAMES, squaresOfUci, title } from "../board/position";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/icons";
import { Link } from "../components/Link";
import { Badge } from "../components/ui";
import { Clock } from "../game/clocks";
import { endText } from "../lib/format";
import { useConnection, useServer, useSpectated } from "../server/context";

/** Only the position after the move is known here, not the one before it. */
export function describeArrival(fen: string, uci: string | null): string {
  if (!uci) return "";
  const { from, to } = squaresOfUci(uci);
  const chess = new Chess(fen);
  const piece = chess.get(to);
  if (!piece) return "";
  const ending = chess.isCheckmate() ? ". Checkmate." : chess.isCheck() ? ". Check." : ".";
  return `${title(colorName(piece.color))} ${uci[4] ? "pawn" : PIECE_NAMES[piece.type]} from ${from} to ${to}${uci[4] ? ` and becomes a ${PIECE_NAMES[piece.type]}` : ""}${ending}`;
}

/** Who plays. A frame doesn't say so, but the lobby's list of live games does. A game leaves that list when it ends. */
function useLiveCard(matchId: string): LiveCard | null {
  const connection = useConnection();
  const { lobby } = useServer();
  const [last, setLast] = useState<LiveCard | null>(null);
  const listed = lobby?.live.find((game) => game.matchId === matchId) ?? null;
  useEffect(() => connection.openLobby(), [connection]);
  useEffect(() => {
    if (listed) setLast(listed);
  }, [listed]);
  return listed ?? last;
}

export function Watch({ matchId }: { matchId: string }) {
  const spectated = useSpectated(matchId);
  const { refused, link } = useServer();
  const card = useLiveCard(matchId);
  const [orientation, setOrientation] = useState<Color>("white");
  const frame = spectated?.frame;
  const lastUci = frame?.lastUci ?? null;
  const lastMove = useMemo(() => (lastUci ? squaresOfUci(lastUci) : null), [lastUci]);
  const said = useMemo(() => (frame ? describeArrival(frame.fen, lastUci) : ""), [frame?.fen, lastUci]);
  if (!frame) {
    const missing = refused[`watch:${matchId}`];
    return (
      <section className="narrow">
        <h1>{missing ? "This game isn’t being shown" : "Loading the game"}</h1>
        <p className={missing ? undefined : "muted"}>
          {missing ? "It may have just ended. Finished games appear here after the delay." : "One moment."}
        </p>
        <Link to={{ name: "home" }}>Back to lobby</Link>
      </section>
    );
  }
  const { fen, clocks, delaySeconds, end } = frame;
  const turn: Color = fen.split(" ")[1] === "b" ? "black" : "white";
  const result = end && endText(end, null);
  const winner: Color | null = end?.result === 1 ? "white" : end?.result === 2 ? "black" : null;
  const player = (color: Color) => (
    <div className={`player${!end && turn === color ? " turn" : ""}${winner === color ? " winner" : ""}`}>
      <span className={`side ${color}`} aria-hidden="true" />
      {card ? <Avatar avatar={color === "white" ? card.whiteAvatar : card.blackAvatar} handle={card[color]} /> : null}
      <span className="player-text">
        <span className="name">{card ? card[color] : title(color)}</span>
        {winner === color ? (
          <span className="crown">
            <Icon name="crown" />
            Winner
          </span>
        ) : null}
      </span>
      <Clock color={color} ms={clocks[color]} since={null} />
    </div>
  );
  return (
    <div className="game">
      <h1 className="sr">Watching a game</h1>
      <div className="game-board">
        {player(other(orientation))}
        <Board
          fen={fen}
          orientation={orientation}
          movable={null}
          lastMove={lastMove}
          announcement={said}
          label={`Chessboard to watch, ${orientation} at the bottom`}
        />
        {player(orientation)}
      </div>
      <div className="game-side">
        <div className={result ? "outcome even" : "headline"}>
          <p className="status" role="status">
            {result ? (
              <>
                <strong>{result.headline}</strong> <span>{result.how}</span>
              </>
            ) : (
              `${title(turn)} to move`
            )}
          </p>
        </div>
        <p>
          <Badge tone="accent">{delaySeconds}s spectator delay</Badge>
        </p>
        <p className="hint">
          You see this game {delaySeconds} seconds late, so nobody can pass moves to a player. The clocks show the time after the last move.
        </p>
        {link === "online" ? null : <p className="reconnecting">Reconnecting…</p>}
        <div className="row">
          <Link to={{ name: "home" }} className="button">
            Back to lobby
          </Link>
          <FlipButton onFlip={() => setOrientation(other)} />
        </div>
      </div>
    </div>
  );
}
