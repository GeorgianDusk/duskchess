import { DEFAULT_TIME_CONTROL, TIME_CONTROL_NAMES, type Side, type TimeControl } from "@duskchess/protocol";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { useChain } from "../../chain/context";
import { Icon } from "../../components/icons";
import { Choice, Notice } from "../../components/ui";
import { useAction } from "../../lib/action";
import { useDismiss, useFloating, type Align } from "../../lib/floating";
import { parseDuskInput, plainDusk, potText, TIME_NAMES, timeInWords } from "../../lib/format";
import { useConnection, useServer } from "../../server/context";
import { agreeTo } from "../../staked/terms";
import { useSignedIn, WalletGate } from "../../staked/WalletGate";

type Mode = "casual" | "private" | "public";

const DUSK = 1_000_000_000n;
const QUICK_PICKS = [10n * DUSK, 20n * DUSK, 50n * DUSK, 100n * DUSK];

/** The amounts to pick with one click, none of them above what the contract takes. A limit of 0 is no limit. */
export function quickPicks(maxLux: bigint): readonly bigint[] {
  if (maxLux === 0n) return QUICK_PICKS;
  const fitting = QUICK_PICKS.filter((lux) => lux <= maxLux);
  if (fitting.length >= 2) return fitting;
  if (maxLux >= 2n * DUSK) return [1n * DUSK, 2n * DUSK];
  if (maxLux >= DUSK) return [DUSK];
  return [maxLux];
}

const SIDES: readonly { value: Side; label: string }[] = [
  { value: "random", label: "Random" },
  { value: "white", label: "White" },
  { value: "black", label: "Black" },
];

/** Five time controls, shown the way a chess player reads them. */
export function TimePicker({ value, onChange }: { value: TimeControl; onChange: (time: TimeControl) => void }) {
  return (
    <fieldset className="times">
      <legend>Time control</legend>
      <div>
        {TIME_CONTROL_NAMES.map((time) => (
          <label key={time} title={timeInWords(time)}>
            <input type="radio" name="time" value={time} checked={value === time} onChange={() => onChange(time)} />
            <span className="num">{time}</span>
            <small>{TIME_NAMES[time]}</small>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** One amount, picked from a preset or typed as a custom entry. */
function EntryPicker(props: {
  customText: string;
  selectedPick: bigint;
  customValid: boolean;
  picks: readonly bigint[];
  note: string;
  onPick: (lux: bigint) => void;
  onType: (text: string) => void;
}) {
  const { customText, selectedPick, customValid, picks, note, onPick, onType } = props;
  const name = useId();
  const usingCustom = customText !== "";
  return (
    <fieldset className="choice entry">
      <legend>Entry</legend>
      <div>
        {picks.map((pick) => (
          <label key={String(pick)}>
            <input
              type="radio"
              name={name}
              aria-label={`${plainDusk(pick)} $DUSK`}
              checked={!usingCustom && pick === selectedPick}
              onChange={() => onPick(pick)}
            />
            <span>{plainDusk(pick)}</span>
          </label>
        ))}
        <span className={usingCustom && customValid ? "amount chosen" : "amount"}>
          <input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder="Custom"
            aria-label="Entry in $DUSK"
            aria-describedby={note}
            aria-invalid={usingCustom && !customValid}
            value={customText}
            onFocus={(event) => event.target.select()}
            onChange={(event) => onType(event.target.value)}
          />
          <span aria-hidden="true">$DUSK</span>
        </span>
      </div>
    </fieldset>
  );
}

/**
 * Opens beside `anchor`, the Play now button, over the lobby, which stays where it is. It isn't modal, because connecting
 * a wallet for a $DUSK table happens in the header. That leaves it open, and a click anywhere else closes it.
 */
export function CreateTable(props: { anchor: RefObject<HTMLButtonElement | null>; align: Align; onClose: (by?: "outside") => void }) {
  const { anchor, align, onClose } = props;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useFloating(true, anchor, box, align);
  useDismiss(true, () => [anchor.current, box.current], (by) => onClose(by === "outside" ? by : undefined));
  useEffect(() => box.current?.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true }), []);
  const connection = useConnection();
  const { lobby, link } = useServer();
  const { registry, tip } = useChain();
  const action = useAction();
  const [chosen, setMode] = useState<Mode>("casual");
  const [time, setTime] = useState<TimeControl>(DEFAULT_TIME_CONTROL);
  const [side, setSide] = useState<Side>("random");
  const [chosenPick, setChosenPick] = useState<bigint>();
  const [customText, setCustomText] = useState("");
  const signedIn = useSignedIn();

  const publicOn = lobby?.publicStakedEnabled === true;
  // The server may turn public stakes off while this form is open.
  const mode = chosen === "public" && !publicOn ? "private" : chosen;
  const staked = mode !== "casual";
  const paused = tip.status?.paused === true;
  const maxLux = tip.status?.maxStakeLux ?? 0n;
  const picks = quickPicks(maxLux);
  const selectedPick = chosenPick !== undefined && picks.includes(chosenPick) ? chosenPick : picks[0]!;
  const usingCustom = customText !== "";
  const entry = usingCustom ? parseDuskInput(customText, maxLux) : ({ ok: true as const, lux: selectedPick });
  // Enter in the amount sends the form even while a missing sign-in keeps its button away.
  const ready = link === "online" && (!staked || (registry.active !== null && !paused && entry.ok && signedIn));
  const modes: { value: Mode; label: string }[] = [
    { value: "casual", label: "Casual · Free" },
    { value: "private", label: "Play for $DUSK" },
    ...(publicOn ? [{ value: "public" as const, label: "Open · $DUSK" }] : []),
  ];
  const create = (): void => {
    if (!ready) return;
    const stake = staked && entry.ok ? String(entry.lux) : "0";
    action.run(async () => {
      await agreeTo(stake, () =>
        connection.createTable({ kind: staked ? "STAKED" : "CASUAL", visibility: mode === "private" ? "PRIVATE" : "PUBLIC", time, side, stakeLux: stake })
      );
      onClose();
    });
  };
  const submit = (
    <button type="submit" className="primary wide" disabled={action.busy || !ready}>
      {action.busy ? "Opening…" : "Open table"}
    </button>
  );

  return (
    <div ref={box} className="create-pop floating" role="dialog" aria-labelledby={`${id}-title`}>
      <div className="create-head">
        <h2 id={`${id}-title`}>New table</h2>
        <button type="button" className="icon-button bare" aria-label="Close" title="Close" onClick={() => onClose()}>
          <Icon name="close" />
        </button>
      </div>
      <form
        className="create stack"
        aria-label="Create table"
        onSubmit={(event) => {
          event.preventDefault();
          create();
        }}
      >
        <Choice legend="Mode" options={modes} value={mode} onChange={setMode} />
        <TimePicker value={time} onChange={setTime} />
        <div className="pair">
          <Choice legend="Your side" options={SIDES} value={side} onChange={setSide} />
          {staked ? (
            <EntryPicker
              customText={customText}
              selectedPick={selectedPick}
              customValid={entry.ok}
              picks={picks}
              note={`${id}-entry`}
              onPick={(lux) => {
                setChosenPick(lux);
                setCustomText("");
              }}
              onType={setCustomText}
            />
          ) : null}
        </div>
        {staked ? (
          <p id={`${id}-entry`} className={entry.ok ? "hint" : "error-text"} aria-live="polite">
            {entry.ok
              ? `${mode === "private" ? "Invite a friend" : "Open lobby"} · Winner takes ${potText(String(entry.lux))} · Draw refunds both.`
              : entry.reason}
          </p>
        ) : null}
        {!staked ? (
          submit
        ) : !registry.active ? (
          <Notice tone="neutral" title="$DUSK games aren’t open yet">
            <p>Casual games work as usual.</p>
          </Notice>
        ) : (
          <>
            {paused ? <Notice tone="warning" title="New $DUSK games are paused" /> : null}
            <WalletGate>{submit}</WalletGate>
          </>
        )}
        {action.error ? (
          <p className="error-text" role="alert">
            {action.error}
          </p>
        ) : null}
      </form>
    </div>
  );
}
