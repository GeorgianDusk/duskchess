/**
 * The board (§3.7): 64 real buttons. Click-click, drag, arrow keys with Enter, and typed moves all end in
 * the same `onMove`. Every mark is a shape in one dark ink, so nothing relies on colour.
 */
import type { Color } from "@duskchess/protocol";
import { Chess } from "chess.js";
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useDismiss } from "../lib/floating";
import { PieceImage, usePreloadedPieces } from "./pieces";
import {
  colorName,
  FILES,
  isLight,
  PIECE_NAMES,
  squaresFor,
  title,
  type BoardMove,
  type PieceSymbol,
  type Promotion,
  type Square,
} from "./position";
import { useLooks, type PieceSetId } from "./theme";

export type BoardProps = Readonly<{
  fen: string;
  orientation: Color;
  lastMove: Readonly<{ from: Square; to: Square }> | null;
  /** Whose pieces this person may move. Null makes the board read-only. */
  movable: Color | "both" | null;
  onMove?: (move: BoardMove) => void;
  /**
   * Which piece slides when the position changes: the one now on `to` comes from `from`. A move that is taken back
   * runs the other way round. Null means that nothing slides, and without it `lastMove` does.
   */
  animateMove?: Readonly<{ from: Square; to: Square }> | null | undefined;
  /** Off, legal moves still work but aren't marked. */
  showHints?: boolean;
  /** Read out when it changes. */
  announcement?: string;
  label?: string;
}>;

const CHOICES: readonly Promotion[] = ["q", "r", "b", "n"];
/** Below this, a press that wobbles is still a click. */
const DRAG_PX = 5;

type Drag = { from: Square; pointerId: number; x: number; y: number; moving: boolean };

type CellProps = Readonly<{
  square: Square;
  color: Color | null;
  type: PieceSymbol | null;
  set: PieceSetId;
  /** The marks, as one string of class names. */
  marks: string;
  notes: string | undefined;
  selected: boolean;
  focusable: boolean;
  /** For a piece that slides in: which move it was, and how many squares away it came from. */
  slide: string | null;
  dx: number;
  dy: number;
  rank: boolean;
  file: boolean;
}>;

/** One square. It is told only plain values, so a change draws the few squares it concerns and leaves the others alone. */
const Cell = memo(function Cell(props: CellProps) {
  const { square, color, type, set, marks, notes, selected, focusable, slide, dx, dy, rank, file } = props;
  return (
    <div role="gridcell">
      <button
        type="button"
        data-square={square}
        className={`cell ${isLight(square) ? "light" : "dark"}${marks}`}
        aria-label={`${square}, ${color && type ? `${color} ${PIECE_NAMES[type]}` : "empty"}`}
        aria-pressed={selected}
        aria-describedby={notes}
        tabIndex={focusable ? 0 : -1}
      >
        {color && type ? <PieceImage key={slide} color={color} type={type} set={set} from={slide === null ? undefined : { x: dx, y: dy }} /> : null}
        {rank ? (
          <span className="rank" aria-hidden="true">
            {square[1]}
          </span>
        ) : null}
        {file ? (
          <span className="file" aria-hidden="true">
            {square[0]}
          </span>
        ) : null}
      </button>
    </div>
  );
});

/** Which square an event on the board belongs to. */
const squareOf = ({ target }: { target: EventTarget }): Square | null =>
  (target instanceof Element ? (target.closest<HTMLElement>("[data-square]")?.dataset.square as Square | undefined) : undefined) ?? null;

/** Drawn again only when something it shows has changed. So `lastMove` and `onMove` have to stay the same until then. */
export const Board = memo(function Board(props: BoardProps) {
  const { fen, orientation, lastMove, movable, onMove, animateMove, showHints = true, announcement = "" } = props;
  const slide = animateMove === undefined ? lastMove : animateMove;
  const id = useId();
  const looks = useLooks();
  usePreloadedPieces(looks.pieces);
  const { chess, check } = useMemo(() => {
    const now = new Chess(fen);
    return { chess: now, check: now.isCheck() ? now.findPiece({ type: "k", color: now.turn() })[0] : undefined };
  }, [fen]);
  const { rows, squares } = useMemo(() => {
    const all = squaresFor(orientation);
    return { rows: all, squares: all.flat() };
  }, [orientation]);
  const turn = colorName(chess.turn());
  const mayMove = movable === "both" || movable === turn;

  const [focused, setFocused] = useState<Square>(orientation === "white" ? "e2" : "e7");
  const [selected, setSelected] = useState<Square | null>(null);
  const [promoting, setPromoting] = useState<{ from: Square; to: Square } | null>(null);
  const [dragging, setDragging] = useState<Square | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const swallowClick = useRef(false);
  /** A piece dropped by hand is already where it belongs, so it doesn't slide there again. */
  const dropped = useRef<Square | null>(null);
  /** The same for the position on the board now, so that drawing it again doesn't start the slide late. */
  const placed = useRef<{ fen: string; square: Square } | null>(null);
  // A drop counts for one new position only. When the move is taken back, the piece slides.
  useEffect(() => {
    placed.current = dropped.current ? { fen, square: dropped.current } : null;
    dropped.current = null;
  }, [fen]);
  const byHand = dropped.current ?? (placed.current?.fen === fen ? placed.current.square : null);

  // A new position makes an old choice meaningless, for example after the opponent's move.
  useEffect(() => {
    setSelected(null);
    setPromoting(null);
    setDragging(null);
    drag.current = null;
  }, [fen, movable]);

  const targets = useMemo(() => {
    const found = new Map<Square, "move" | "capture">();
    if (selected) {
      for (const move of chess.moves({ square: selected, verbose: true })) found.set(move.to, move.captured ? "capture" : "move");
    }
    return found;
  }, [chess, selected]);

  const isMine = (square: Square): boolean => {
    const piece = chess.get(square);
    return mayMove && piece !== undefined && colorName(piece.color) === turn;
  };
  const buttonOf = (square: Square): HTMLButtonElement | null | undefined =>
    grid.current?.querySelector<HTMLButtonElement>(`[data-square="${square}"]`);

  const tryMove = (from: Square, to: Square): boolean => {
    const moves = chess.moves({ square: from, verbose: true }).filter((move) => move.to === to);
    if (!moves.length) return false;
    if (moves.some((move) => move.promotion)) {
      setPromoting({ from, to });
      return true;
    }
    setSelected(null);
    onMove?.({ from, to });
    return true;
  };

  const choose = (square: Square): void => {
    setFocused(square);
    if (!mayMove) return;
    if (selected === square) return setSelected(null);
    if (selected && tryMove(selected, square)) return;
    setSelected(isMine(square) ? square : null);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const square = squareOf(event);
    if (!square) return;
    const at = squares.indexOf(square);
    const [x, y] = [at % 8, Math.floor(at / 8)];
    const to = {
      ArrowLeft: [x - 1, y],
      ArrowRight: [x + 1, y],
      ArrowUp: [x, y - 1],
      ArrowDown: [x, y + 1],
      Home: [0, y],
      End: [7, y],
    }[event.key];
    if (to) {
      event.preventDefault();
      const next = rows[Math.min(7, Math.max(0, to[1]!))]![Math.min(7, Math.max(0, to[0]!))]!;
      setFocused(next);
      buttonOf(next)?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      // Handled here, so the browser's own click can't count it twice.
      event.preventDefault();
      if (!event.repeat) choose(square);
    } else if (event.key === "Escape" && selected) {
      event.preventDefault();
      setSelected(null);
    }
  };

  const squareAt = (x: number, y: number): Square | null => {
    const box = grid.current?.getBoundingClientRect();
    if (!box?.width || x < box.left || y < box.top || x >= box.right || y >= box.bottom) return null;
    const column = Math.floor(((x - box.left) / box.width) * 8);
    const row = Math.floor(((y - box.top) / box.height) * 8);
    return rows[row]?.[column] ?? null;
  };
  /** Moves the piece itself and not React, so dragging stays smooth. */
  const moveGhost = (x: number, y: number): void => {
    const box = grid.current?.getBoundingClientRect();
    if (ghost.current && box) ghost.current.style.transform = under(x - box.left, y - box.top);
  };

  const onPointerDown = (event: ReactPointerEvent): void => {
    swallowClick.current = false;
    dropped.current = null;
    const square = squareOf(event);
    if (event.button !== 0 || !square || !isMine(square) || promoting) return;
    drag.current = { from: square, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
  };
  const onPointerMove = (event: ReactPointerEvent): void => {
    const now = drag.current;
    if (!now || event.pointerId !== now.pointerId) return;
    if (!now.moving) {
      if (Math.hypot(event.clientX - now.x, event.clientY - now.y) < DRAG_PX) return;
      now.moving = true;
      grid.current?.setPointerCapture?.(event.pointerId);
      setSelected(now.from);
      setFocused(now.from);
      setDragging(now.from);
    }
    moveGhost(event.clientX, event.clientY);
  };
  const onPointerUp = (event: ReactPointerEvent): void => {
    const now = drag.current;
    drag.current = null;
    if (!now?.moving) return;
    setDragging(null);
    // The browser may still report a click for this press. It comes at once or never.
    swallowClick.current = true;
    setTimeout(() => (swallowClick.current = false), 0);
    const to = squareAt(event.clientX, event.clientY);
    dropped.current = to;
    if (!to || to === now.from || !tryMove(now.from, to)) {
      dropped.current = null;
      setSelected(to === now.from ? now.from : null);
    }
  };
  const onPointerCancel = (): void => {
    drag.current = null;
    setDragging(null);
  };

  const draggedPiece = dragging ? chess.get(dragging) : undefined;

  return (
    <div className="board-frame" data-board={looks.board}>
      <div
        ref={grid}
        className={`board${mayMove ? " live" : ""}`}
        role="grid"
        aria-label={props.label ?? `Chessboard, ${orientation} at the bottom`}
        onFocus={(event) => setFocused((now) => squareOf(event) ?? now)}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClick={(event) => {
          const square = squareOf(event);
          if (swallowClick.current) swallowClick.current = false;
          else if (square) choose(square);
        }}
      >
        {rows.map((row, y) => (
          <div role="row" key={y}>
            {row.map((square, x) => {
              const piece = chess.get(square);
              const target = showHints ? targets.get(square) : undefined;
              const last = lastMove !== null && (lastMove.from === square || lastMove.to === square);
              const color = piece ? colorName(piece.color) : null;
              const notes = [target && `${id}-${target}`, last && `${id}-last`, square === check && `${id}-check`].filter(Boolean);
              const marks = [
                mayMove && color === turn && "own",
                selected === square && "selected",
                last && "last",
                target,
                square === check && "check",
                dragging === square && "lifted",
              ].filter(Boolean);
              const slides = piece !== undefined && slide?.to === square && byHand !== square;
              const { x: dx, y: dy } = slides ? slideFrom(squares, slide) : STILL;
              return (
                <Cell
                  key={square}
                  square={square}
                  color={color}
                  type={piece?.type ?? null}
                  set={looks.pieces}
                  marks={marks.map((mark) => ` ${mark}`).join("")}
                  notes={notes.length ? notes.join(" ") : undefined}
                  selected={selected === square}
                  focusable={focused === square}
                  slide={slides ? fen : null}
                  dx={dx}
                  dy={dy}
                  rank={x === 0}
                  file={y === 7}
                />
              );
            })}
          </div>
        ))}
        {draggedPiece ? (
          <div ref={ghost} className="ghost" aria-hidden="true" style={startOf(drag.current, grid.current)}>
            <PieceImage color={colorName(draggedPiece.color)} type={draggedPiece.type} set={looks.pieces} />
          </div>
        ) : null}
      </div>
      {promoting ? (
        <PromotionPicker
          color={turn}
          set={looks.pieces}
          square={promoting.to}
          orientation={orientation}
          onPick={(promotion) => {
            const { from, to } = promoting;
            setPromoting(null);
            setSelected(null);
            buttonOf(to)?.focus();
            onMove?.({ from, to, promotion });
          }}
          onCancel={(by) => {
            dropped.current = null;
            setPromoting(null);
            // Whoever clicked something else on the page is already there.
            if (by !== "outside") buttonOf(promoting.from)?.focus();
          }}
        />
      ) : null}
      <div hidden>
        <span id={`${id}-move`}>legal move</span>
        <span id={`${id}-capture`}>legal capture</span>
        <span id={`${id}-last`}>last move</span>
        <span id={`${id}-check`}>in check</span>
      </div>
      <p className="sr" role="status" aria-live="polite" data-testid="moves-aloud">
        {announcement}
      </p>
    </div>
  );
});

const STILL = { x: 0, y: 0 };

/** Puts the lifted piece's middle there. In three dimensions, so the browser only moves its picture and draws nothing. */
const under = (x: number, y: number): string => `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;

/** How many squares away the piece was, for the slide. */
function slideFrom(squares: readonly Square[], { from, to }: { from: Square; to: Square }): { x: number; y: number } {
  const [a, b] = [squares.indexOf(from), squares.indexOf(to)];
  return { x: (a % 8) - (b % 8), y: Math.floor(a / 8) - Math.floor(b / 8) };
}

/** Where the lifted piece starts, before the first pointer event after the render. */
function startOf(drag: Drag | null, grid: HTMLElement | null): CSSProperties | undefined {
  const box = grid?.getBoundingClientRect();
  if (!drag || !box) return undefined;
  return { transform: under(drag.x - box.left, drag.y - box.top) };
}

function PromotionPicker(props: {
  color: Color;
  set: PieceSetId;
  square: Square;
  orientation: Color;
  onPick: (promotion: Promotion) => void;
  onCancel: (by?: "outside") => void;
}) {
  const { color, set, square, orientation, onPick, onCancel } = props;
  const layer = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  useDismiss(true, () => [layer.current], (by) => onCancel(by === "outside" ? by : undefined));
  useEffect(() => first.current?.focus(), []);
  const file = FILES.indexOf(square[0]!);
  const column = orientation === "white" ? file : 7 - file;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Tab: event.shiftKey ? -1 : 1 }[event.key];
    if (step) {
      // Focus stays in here until a piece is chosen or the move is taken back.
      event.preventDefault();
      buttons[(at + step + buttons.length) % buttons.length]?.focus();
    }
  };
  return (
    <div ref={layer} className="promotion-layer" onClick={() => onCancel()}>
      <div
        className={`promotion ${color === orientation ? "at-top" : "at-bottom"}`}
        style={{ "--column": Math.min(4, Math.max(0, column - 1)) } as CSSProperties}
        role="dialog"
        aria-modal="true"
        aria-label={`${title(color)} pawn reaches ${square}. Choose the new piece.`}
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
      >
        {CHOICES.map((choice, i) => (
          <button key={choice} ref={i === 0 ? first : undefined} type="button" aria-label={PIECE_NAMES[choice]} onClick={() => onPick(choice)}>
            <PieceImage color={color} type={choice} set={set} />
          </button>
        ))}
      </div>
    </div>
  );
}
