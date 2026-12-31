import { memo } from "react";
import { Icon } from "../components/icons";
import { morphTo } from "../lib/morph";
import { Board } from "./Board";
import { FlipButton } from "./FlipButton";
import { MoveInput } from "./MoveInput";
import { practice, usePractice } from "./practice-store";
import type { BoardMove } from "./position";
import { ResetConfirmButton } from "./ResetConfirmButton";

const play = (move: BoardMove): void => practice.play(move);

/** The board itself, the same on the lobby and on the practice page. */
export function PracticeGrid() {
  const { step, orientation, lastMove, animateMove, showHints } = usePractice();
  return (
    <Board
      fen={step.fen}
      orientation={orientation}
      movable="both"
      lastMove={lastMove}
      animateMove={animateMove}
      showHints={showHints}
      announcement={step.said}
      label={`Practice board, ${orientation} at the bottom`}
      onMove={play}
    />
  );
}

/** A board to move pieces on while waiting. Nothing about it leaves this page, and nothing in the lobby draws it again. */
export const PracticeBoard = memo(function PracticeBoard({ note }: { note?: string }) {
  const { step, moves, cursor } = usePractice();
  return (
    <div className="practice">
      <div className="practice-head">
        <h2>Practice</h2>
        <span className="readout" aria-hidden="true" />
        <button
          type="button"
          className="icon-button"
          aria-label="Open full Practice board"
          title="Open full Practice board"
          onClick={() => morphTo({ name: "practice" })}
        >
          <Icon name="expand" />
        </button>
      </div>
      <PracticeGrid />
      <div className="practice-bar" role="group" aria-label="Board controls">
        <button type="button" className="icon-button" aria-label="Take back" title="Take back" disabled={cursor === 0} onClick={() => practice.takeBack()}>
          <Icon name="undo" />
        </button>
        <button type="button" className="icon-button" aria-label="Redo" title="Redo" disabled={cursor === moves.length} onClick={() => practice.redo()}>
          <Icon name="redo" />
        </button>
        <FlipButton onFlip={() => practice.flip()} />
        <ResetConfirmButton />
        <MoveInput fen={step.fen} disabled={false} onMove={play} />
      </div>
      {note ? <p className="hint">{note}</p> : null}
    </div>
  );
});
