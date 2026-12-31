import { STANDARD_FEN } from "@duskchess/game-record";
import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "../components/icons";
import { useDismiss, useFloating } from "../lib/floating";
import { practice, usePractice } from "./practice-store";

/** Takes the practice board back to the standard start, after a small question beside the button. */
export function ResetConfirmButton() {
  const { moves, startFen } = usePractice();
  const [open, setOpen] = useState(false);
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusBack = useRef(false);

  const close = (): void => {
    focusBack.current = true;
    setOpen(false);
  };

  useFloating(open, trigger, question);
  useDismiss(open, () => [anchor.current], (by) => (by === "escape" ? close() : setOpen(false)));

  useEffect(() => {
    // The harmless answer, so a second press of Enter or Space changes nothing.
    if (open) return cancel.current?.focus({ preventScroll: true });
    if (!focusBack.current) return;
    focusBack.current = false;
    // After a reset there is nothing left to reset, and a disabled button can't hold the focus. Its neighbour can.
    const button = trigger.current?.disabled ? anchor.current?.parentElement?.querySelector<HTMLButtonElement>("button:not(:disabled)") : trigger.current;
    button?.focus({ preventScroll: true });
  }, [open]);

  return (
    <div ref={anchor} className="reset">
      <button
        ref={trigger}
        type="button"
        className="icon-button"
        aria-label="Reset game"
        title="Reset game"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={moves.length === 0 && startFen === STANDARD_FEN}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="reset" />
      </button>
      {open ? (
        <div ref={question} id={id} className="reset-question floating" role="dialog" aria-labelledby={`${id}-text`} tabIndex={-1}>
          <p id={`${id}-text`}>Reset to standard start?</p>
          <div className="row">
            <button
              type="button"
              className="small danger"
              onClick={() => {
                practice.resetToStandard();
                close();
              }}
            >
              Reset
            </button>
            <button ref={cancel} type="button" className="small" onClick={close}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
