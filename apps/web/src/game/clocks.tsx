/**
 * Clocks as the server sent them, counted down here only for show. The server alone decides who is out of time. Each one
 * looks at the time by itself and draws only its own few digits, so a running clock never touches the board.
 */
import { FIRST_MOVE_MS } from "@duskchess/game-record";
import type { Color } from "@duskchess/protocol";
import { useEffect, useRef, useState } from "react";
import { title } from "../board/position";
import { clockText } from "../lib/format";
import { useTicking } from "../lib/hooks";
import type { MatchState } from "../server/state";

const TICK_MS = 100;
const LOW_MS = 10_000;

/** `since` is the `performance.now()` at which `ms` was right, or null while that clock stands still. */
const leftOf = (ms: number, since: number | null): number => (since === null ? ms : Math.max(0, ms - Math.max(0, performance.now() - since)));

export function Clock({ color, ms, since }: { color: Color; ms: number; since: number | null }) {
  const running = since !== null;
  const text = useTicking(() => clockText(leftOf(ms, since)), running ? TICK_MS : null);
  const low = leftOf(ms, since) <= LOW_MS;
  return (
    <span className={`clock num${running ? " running" : ""}${low ? " low" : ""}`} role="timer" aria-label={`${title(color)} clock`}>
      {text}
    </span>
  );
}

/** When the 60 s for a first move began, which aren't charged to any clock. Null at any other time. */
export const firstMoveSince = ({ view, turnAt }: MatchState): number | null =>
  view.phase === "LIVE" && view.clocks.running === null && !view.pausedByServer && view.ply < 2 ? turnAt : null;

export function FirstMoveTimer({ since }: { since: number }) {
  const seconds = useTicking(() => Math.ceil(leftOf(FIRST_MOVE_MS, since) / 1_000), TICK_MS);
  return (
    <span className="first-move">
      First move in <span className="num">{seconds} s</span>
    </span>
  );
}

const ALERTS_MS = [30_000, 10_000] as const;

/** Says each clock once as it passes 30 s and 10 s (§3.7). */
export function ClockAlerts({ match, you }: { match: MatchState; you: Color | null }) {
  const { running, ...clocks } = match.view.clocks;
  /** The last of the alerts that this clock is past. */
  const useStage = (color: Color): number => {
    const since = running === color ? match.clocksAt : null;
    return useTicking(() => ALERTS_MS.findLast((at) => leftOf(clocks[color], since) <= at) ?? Infinity, since === null ? null : TICK_MS);
  };
  const [white, black] = [useStage("white"), useStage("black")];
  const before = useRef({ white, black });
  const [said, setSaid] = useState("");
  useEffect(() => {
    const now = { white, black };
    if (running && now[running] < before.current[running]) {
      setSaid(`${you === running ? "You have" : `${title(running)} has`} ${now[running] / 1_000} seconds left.`);
    }
    before.current = now;
  }, [white, black, running, you]);
  return (
    <p className="sr" aria-live="assertive" data-testid="clocks-aloud">
      {said}
    </p>
  );
}
