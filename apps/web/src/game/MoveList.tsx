import type { MatchView } from "@duskchess/protocol";
import { memo, useEffect, useRef } from "react";
import { spentText } from "../lib/format";

type Entry = MatchView["moves"][number];

/** The moves in standard notation, each with the time it took. The last one stays in view when the list gets shorter. */
export const MoveList = memo(function MoveList({ moves, over }: { moves: readonly Entry[]; over: boolean }) {
  const list = useRef<HTMLOListElement>(null);
  const some = moves.length > 0;
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [moves.length]);
  useEffect(() => {
    const box = list.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    // Not for someone who has scrolled up to read an earlier move.
    let atEnd = true;
    const onScroll = (): void => void (atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 4);
    const sizes = new ResizeObserver(() => {
      if (atEnd) box.scrollTop = box.scrollHeight;
    });
    sizes.observe(box);
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      sizes.disconnect();
      box.removeEventListener("scroll", onScroll);
    };
  }, [some]);
  // As tall as the list will be, so the buttons below it don't jump with the first move.
  if (!some) return <p className="moves muted">{over ? "No moves were made." : "No moves yet."}</p>;
  const pairs = Array.from({ length: Math.ceil(moves.length / 2) }, (_, i) => [moves[i * 2], moves[i * 2 + 1]] as const);
  const cell = (move: Entry | undefined) =>
    move ? (
      <span className="ply">
        <b>{move.san}</b> <span className="spent num">{spentText(move.elapsedMs)}</span>
      </span>
    ) : (
      <span />
    );
  return (
    <ol ref={list} className="moves" aria-label="Moves" tabIndex={0}>
      {pairs.map(([white, black], i) => (
        <li key={i}>
          <span className="number num">{i + 1}.</span>
          {cell(white)}
          {cell(black)}
        </li>
      ))}
    </ol>
  );
});
