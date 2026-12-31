import { Chess } from "chess.js";
import { useId, useState } from "react";
import { readMove, type BoardMove } from "./position";

/** A move as text, for a keyboard, a voice or a screen reader. */
export function MoveInput(props: { fen: string; disabled: boolean; onMove: (move: BoardMove) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="move-input"
      onSubmit={(event) => {
        event.preventDefault();
        if (props.disabled) return;
        const read = readMove(new Chess(props.fen), text);
        if (!read.ok) return setError(read.why);
        setText("");
        setError(null);
        props.onMove(read.move);
      }}
    >
      <label htmlFor={id} className="sr">
        Type a move
      </label>
      <div>
        <input
          id={id}
          className="mono"
          value={text}
          placeholder="e4, Nf3…"
          maxLength={12}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={error !== null}
          aria-describedby={`${id}-note`}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
        />
        <button type="submit" disabled={props.disabled}>
          Move
        </button>
      </div>
      <p id={`${id}-note`} className="error-text" role="alert">
        {error}
      </p>
    </form>
  );
}
