/** The practice board at full size. It is all on this page: no server, no wallet, and nothing is sent. */
import type { Color } from "@duskchess/protocol";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { MoveInput } from "../board/MoveInput";
import { Piece } from "../board/pieces";
import { FlipButton } from "../board/FlipButton";
import { ENDGAMES, materialOf, OPENINGS, pgnOf, practice, statusOf, usePractice, type Preset, type Step } from "../board/practice-store";
import { other, PIECE_NAMES, title, type PieceSymbol } from "../board/position";
import { PracticeGrid } from "../board/PracticeBoard";
import { ResetConfirmButton } from "../board/ResetConfirmButton";
import { Icon } from "../components/icons";
import { Link } from "../components/Link";
import { Tabs } from "../components/Tabs";
import { Badge, CopyButton } from "../components/ui";
import { useLooks } from "../board/theme";
import { useVictory } from "../lib/delight";
import { isMorphing, morphTo } from "../lib/morph";

/** "2 pawns, 1 knight" */
function inWords(pieces: readonly PieceSymbol[]): string {
  const counts = new Map<PieceSymbol, number>();
  for (const piece of pieces) counts.set(piece, (counts.get(piece) ?? 0) + 1);
  return [...counts].map(([piece, n]) => `${n} ${PIECE_NAMES[piece]}${n === 1 ? "" : "s"}`).join(", ");
}

function Side({ color, turn, taken, ahead }: { color: Color; turn: boolean; taken: readonly PieceSymbol[]; ahead: number }) {
  const { board } = useLooks();
  return (
    <div className={`player${turn ? " turn" : ""}`} data-side={color}>
      <span className={`side ${color}`} aria-hidden="true" />
      <span className="practice-name">{title(color)}</span>
      <span className="captured">
        {taken.length ? (
          <>
            <span className="sr">has taken {inWords(taken)}</span>
            <span className="captured-pieces" data-board={board} aria-hidden="true">
              {taken.map((piece, i) => (
                <span key={i} className={piece === taken[i - 1] ? "same" : undefined}>
                  <Piece color={other(color)} type={piece} />
                </span>
              ))}
            </span>
          </>
        ) : null}
        {ahead > 0 ? (
          <span className="ahead num">
            <span className="sr">ahead by </span>+{ahead}
          </span>
        ) : null}
      </span>
      <span className="readout" aria-hidden="true" />
      {turn ? <Badge tone="accent">To move</Badge> : null}
    </div>
  );
}

function Moves({ steps, cursor }: { steps: readonly Step[]; cursor: number }) {
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const now = box.querySelector<HTMLElement>('[tabindex="0"]');
    if (!now) return;
    if (box.contains(document.activeElement)) now.focus({ preventScroll: true });
    // Scrolls the list alone. `scrollIntoView` would move the page away from the board as well.
    const [shown, row] = [box.getBoundingClientRect(), now.getBoundingClientRect()];
    if (cursor === 0) box.scrollTop = 0;
    else if (row.top < shown.top) box.scrollTop -= shown.top - row.top;
    else if (row.bottom > shown.bottom) box.scrollTop += row.bottom - shown.bottom;
  }, [cursor, steps]);
  if (steps.length === 1) return <p className="muted">No moves yet.</p>;

  const [, side, , , , first = "1"] = steps[0]!.fen.split(" ");
  // A line can start with Black's move. White's half of that row stays empty.
  const skipped = side === "b" ? 1 : 0;
  const rows = Math.ceil((steps.length - 1 + skipped) / 2);
  const cell = (row: number, half: 0 | 1) => {
    const ply = row * 2 + half + 1 - skipped;
    const step = steps[ply];
    if (ply < 1 || !step) return <span className="muted">{ply < 1 ? "…" : ""}</span>;
    return (
      <button
        type="button"
        className="ply"
        aria-label={`${Number(first) + row}${half ? "…" : "."} ${step.san}`}
        aria-current={ply === cursor ? "step" : undefined}
        // One tab stop for the whole list. The arrow keys walk it, as they do everywhere on this page.
        tabIndex={ply === Math.max(1, cursor) ? 0 : -1}
        onClick={() => practice.goTo(ply)}
      >
        {step.san}
      </button>
    );
  };
  return (
    <ol ref={list} className="moves practice-moves" aria-label="Moves">
      {Array.from({ length: rows }, (_, row) => (
        <li key={row}>
          <span className="number num">{Number(first) + row}.</span>
          {cell(row, 0)}
          {cell(row, 1)}
        </li>
      ))}
    </ol>
  );
}

const PRESETS = [...OPENINGS, ...ENDGAMES];
/** The preset on the board, or nothing once a move has been made from it. */
const presetOf = (startFen: string, moves: readonly string[]): Preset | undefined =>
  PRESETS.find((each) => each.fen === startFen && (each.moves ?? []).join() === moves.join());

function Presets({ startFen, moves }: { startFen: string; moves: readonly string[] }) {
  const id = useId();
  const group = (label: string, presets: readonly Preset[]) => (
    <optgroup label={label}>
      {presets.map(({ name }) => (
        <option key={name}>{name}</option>
      ))}
    </optgroup>
  );
  return (
    <div className="presets">
      <label htmlFor={id}>Presets</label>
      <select
        id={id}
        value={presetOf(startFen, moves)?.name ?? ""}
        onChange={(event) => {
          const preset = PRESETS.find(({ name }) => name === event.target.value);
          if (preset) practice.loadPreset(preset.fen, preset.moves);
        }}
      >
        <option value="" disabled>
          Your own position
        </option>
        {group("Openings", OPENINGS)}
        {group("Endgames", ENDGAMES)}
      </select>
    </div>
  );
}

/** The PGN plays the whole game through, so it is made only while someone looks at it. */
function PositionPanel({ startFen, moves, steps, fen }: { startFen: string; moves: readonly string[]; steps: readonly Step[]; fen: string }) {
  const pgn = useMemo(() => pgnOf({ startFen, moves, steps }), [startFen, moves, steps]);
  return (
    <div className="stack">
      <LoadFen />
      <Copyable label="FEN" text={fen} />
      <Copyable label="PGN" text={pgn} />
    </div>
  );
}

const Copyable = ({ label, text }: { label: string; text: string }) => (
  <div className="command">
    <div>
      <span>{label}</span>
      <CopyButton text={text} label={`Copy ${label}`} />
    </div>
    {/* It scrolls when it is long, so the keyboard has to reach it. */}
    <pre tabIndex={0} role="group" aria-label={label}>
      <code>{text}</code>
    </pre>
  </div>
);

function LoadFen() {
  const id = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const read = practice.loadFen(text);
    setError(read.ok ? null : read.why);
    if (read.ok) setText("");
  };
  return (
    <form className="field" onSubmit={submit}>
      <label htmlFor={id}>Load a position (FEN)</label>
      <div className="share">
        <input
          id={id}
          className="mono"
          value={text}
          placeholder="Paste a position"
          maxLength={200}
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
        <button type="submit">Load</button>
      </div>
      <p id={`${id}-note`} className="error-text" role="alert">
        {error}
      </p>
    </form>
  );
}

const KEYS: Readonly<Record<string, () => void>> = {
  ArrowLeft: () => practice.takeBack(),
  ArrowRight: () => practice.redo(),
  Home: () => practice.goTo(0),
  End: () => practice.goTo(practice.snapshot().moves.length),
};

/**
 * Left, Right, Home and End step through the game. On the board those keys already walk the squares, which is how
 * it is played without a mouse. So there they step through the game only after a click or a tap on the board, and
 * Tab, Enter or Space gives them back to the squares.
 */
function useHistoryKeys(): void {
  useEffect(() => {
    let pointed = false;
    const gridOf = (target: EventTarget | null): Element | null => (target instanceof Element ? target.closest('[role="grid"]') : null);
    const onPointer = (event: Event): void => {
      if (gridOf(event.target)) pointed = true;
    };
    const onKey = (event: KeyboardEvent): void => {
      if (["Tab", "Enter", " "].includes(event.key)) pointed = false;
      const act = KEYS[event.key];
      if (!act || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="tablist"], pre, dusk-connect-button')) return;
      if (gridOf(event.target) && !pointed) return;
      event.preventDefault();
      // Before the board hears of it, so one key never does both.
      event.stopPropagation();
      act();
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);
}

export function Practice() {
  const game = usePractice();
  const { steps, step, cursor, moves, orientation, showHints, startFen } = game;
  const status = useMemo(() => statusOf({ steps, cursor }), [steps, cursor]);
  const { taken, lead } = useMemo(() => materialOf({ steps, cursor }), [steps, cursor]);
  // Decided once. When the board grows out of the lobby, the browser already animates the way in.
  const [enters] = useState(() => !isMorphing());
  const [panel, setPanel] = useState<"moves" | "position">("moves");
  // A mate is always the last move of its line, so the line names it.
  const victory = useVictory(step.san.endsWith("#") ? moves : null);
  useHistoryKeys();

  const turn: Color = step.fen.split(" ")[1] === "b" ? "black" : "white";
  const side = (color: Color) => (
    <Side color={color} turn={!status.over && turn === color} taken={taken[color]} ahead={color === "white" ? lead : -lead} />
  );
  const atStart = cursor === 0;
  const atEnd = cursor === moves.length;
  return (
    <div className={`game practice-page${enters ? " enters" : ""}`}>
      <div className="game-board">
        {side(other(orientation))}
        <PracticeGrid />
        {side(orientation)}
      </div>
      <div className="game-side">
        <div className="practice-head">
          <h1>Practice</h1>
          <Link to={{ name: "home" }} go={morphTo} className="button small">
            <Icon name="shrink" />
            Back to lobby
          </Link>
        </div>

        <div ref={victory} className={status.over ? "practice-status over" : "practice-status"}>
          <p className="status" role="status">
            {status.text}
          </p>
          {status.over ? (
            <button type="button" className="primary" onClick={() => practice.resetToStandard()}>
              Reset game
            </button>
          ) : null}
        </div>

        <Presets startFen={startFen} moves={moves} />

        <Tabs
          label="Game"
          className="card"
          value={panel}
          onChange={setPanel}
          tabs={[
            { id: "moves", label: "Moves", panel: <Moves steps={steps} cursor={cursor} /> },
            {
              id: "position",
              label: "Position & PGN",
              panel: <PositionPanel startFen={startFen} moves={moves} steps={steps} fen={step.fen} />,
            },
          ]}
        />

        <div className="practice-actions" role="group" aria-label="Board controls">
          <button type="button" className="icon-button" aria-label="First position" title="First position (Home)" disabled={atStart} onClick={() => practice.goTo(0)}>
            <Icon name="first" />
          </button>
          <button type="button" className="icon-button" aria-label="Take back" title="Take back (Left arrow)" disabled={atStart} onClick={() => practice.takeBack()}>
            <Icon name="back" />
          </button>
          <button type="button" className="icon-button" aria-label="Redo" title="Redo (Right arrow)" disabled={atEnd} onClick={() => practice.redo()}>
            <Icon name="forward" />
          </button>
          <button type="button" className="icon-button" aria-label="Last position" title="Last position (End)" disabled={atEnd} onClick={() => practice.goTo(moves.length)}>
            <Icon name="last" />
          </button>
          <span className="divider" aria-hidden="true" />
          <FlipButton onFlip={() => practice.flip()} />
          <button
            type="button"
            className="icon-button toggle"
            aria-label="Legal move hints"
            title={showHints ? "Legal move hints are on" : "Legal move hints are off"}
            aria-pressed={showHints}
            onClick={() => practice.toggleHints()}
          >
            <Icon name="hints" />
          </button>
          <ResetConfirmButton />
        </div>

        <MoveInput fen={step.fen} disabled={false} onMove={(move) => practice.play(move)} />
      </div>
    </div>
  );
}
