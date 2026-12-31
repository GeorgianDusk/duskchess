/** Where something with a few fixed stages stands. The mark and the hidden word say it, not only the colour. */
import { Icon } from "./icons";

const SAID = { done: "done", active: "now", todo: "later" } as const;

/** `at` is the stage that is going on. Past the last one, all of them are done. */
export const Steps = ({ label, steps, at }: { label: string; steps: readonly string[]; at: number }) => (
  <ol className="steps" aria-label={label}>
    {steps.map((step, i) => {
      const state = i < at ? "done" : i === at ? "active" : "todo";
      return (
        <li key={step} className={state} aria-current={state === "active" ? "step" : undefined}>
          <span className="step-mark num" aria-hidden="true">
            {state === "done" ? <Icon name="check" /> : i + 1}
          </span>
          <span className="step-name">{step}</span>
          <span className="sr"> ({SAID[state]})</span>
        </li>
      );
    })}
  </ol>
);
