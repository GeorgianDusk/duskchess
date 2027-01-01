import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { MatchState } from "@duskchess/escrow-client";

export type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

/** The word carries the meaning. The colour only repeats it. */
export const Badge = ({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) => (
  <span className={`badge ${tone}`}>{children}</span>
);

/** The contract's states in the words of players. */
const STATES: Readonly<Record<MatchState, Readonly<{ tone: Tone; text: string }>>> = {
  Created: { tone: "accent", text: "Waiting" },
  Funded: { tone: "success", text: "In progress" },
  Verification: { tone: "warning", text: "Checking result" },
  Settled: { tone: "success", text: "Finished" },
  Drawn: { tone: "neutral", text: "Draw" },
  Void: { tone: "neutral", text: "Voided" },
  Expired: { tone: "warning", text: "Closed" },
  Claimed: { tone: "neutral", text: "Paid out" },
};

export const StateBadge = ({ state }: { state: MatchState }) => <Badge tone={STATES[state].tone}>{STATES[state].text}</Badge>;

export const Notice = ({ tone, title, children }: { tone: Tone; title: string; children?: ReactNode }) => (
  <div className={`notice ${tone}`}>
    <strong>{title}</strong>
    {children ? <div>{children}</div> : null}
  </div>
);

/**
 * Words on a button that change for a moment. `or` is the longest that may stand there instead, and the button keeps room
 * for it, so nothing beside it moves. It is drawn by the styles, where neither a screen reader nor a search finds it.
 */
export const Steady = ({ or, children }: { or: string; children: ReactNode }) => (
  <span className="steady" data-or={or}>
    <span>{children}</span>
  </span>
);

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setResult("copied");
    } catch {
      setResult("failed");
    }
    // From the last click on, or an earlier one would take the word away too soon.
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), 2_000);
  };
  return (
    <button type="button" className="quiet" onClick={() => void copy()}>
      <Steady or={label.length > "Copied".length ? label : "Copied"}>
        <span aria-live="polite">{result === "copied" ? "Copied" : result === "failed" ? "Select it to copy" : label}</span>
      </Steady>
    </button>
  );
}

/** A long value, shortened in the middle for reading. The full text is in the title and the copy button. */
export function Long({ value, copy = true }: { value: string; copy?: boolean }) {
  const short = value.length > 24 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
  return (
    <span className="long">
      <code title={value}>{short}</code>
      {copy ? <CopyButton text={value} /> : null}
    </span>
  );
}

export function Field(props: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: (ids: { id: string; "aria-describedby": string | undefined; "aria-invalid": boolean }) => ReactNode;
}) {
  const id = useId();
  const note = props.error ?? props.hint;
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      {props.children({ id, "aria-describedby": note ? `${id}-note` : undefined, "aria-invalid": Boolean(props.error) })}
      {note ? (
        <p id={`${id}-note`} className={props.error ? "error-text" : "hint"}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

export function Choice<T extends string>(props: {
  legend: string;
  options: readonly Readonly<{ value: T; label: string }>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="choice">
      <legend>{props.legend}</legend>
      <div>
        {props.options.map((option) => (
          <label key={option.value}>
            <input
              type="radio"
              name={name}
              checked={props.value === option.value}
              onChange={() => props.onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export const Command = ({ label, text }: { label: string; text: string }) => (
  <div className="command">
    <div>
      <span>{label}</span>
      <CopyButton text={text} />
    </div>
    <pre>
      <code>{text}</code>
    </pre>
  </div>
);
