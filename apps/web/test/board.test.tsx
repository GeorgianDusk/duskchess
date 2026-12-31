// @vitest-environment jsdom
/** §3.7: a whole game without a mouse, every mark readable without colour, and every move spoken. */
import { Chess } from "chess.js";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Board, type BoardProps } from "../src/board/Board";
import { MoveInput } from "../src/board/MoveInput";
import { describeMove, readMove, Replay, squaresFor, type BoardMove } from "../src/board/position";
import { PracticeBoard } from "../src/board/PracticeBoard";
import { STANDARD_FEN } from "@duskchess/game-record";
import { button, cell, cleanUp, click, press, show, submit, text, type } from "./render";

afterEach(cleanUp);

const FILES = "abcdefgh";
const aloud = (): string => document.querySelector('[data-testid="moves-aloud"]')?.textContent ?? "";
/** What a screen reader adds to the label: the text of every described-by target. */
const notes = (square: string): string =>
  (cell(square).getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => (id ? document.getElementById(id)?.textContent : ""))
    .join(", ");

const board = (props: Partial<BoardProps> = {}) => {
  const onMove = vi.fn<(move: BoardMove) => void>();
  return show(<Board fen={STANDARD_FEN} orientation="white" lastMove={null} movable="white" onMove={onMove} {...props} />).then(() => onMove);
};

/** Walks there with arrow keys only, from wherever the focus is. */
async function walkTo(square: string, orientation: "white" | "black" = "white"): Promise<void> {
  const at = document.activeElement?.getAttribute("data-square");
  if (!at) throw new Error("the board has lost the focus");
  const flip = orientation === "white" ? 1 : -1;
  const dx = (FILES.indexOf(square[0]!) - FILES.indexOf(at[0]!)) * flip;
  const dy = (Number(square[1]) - Number(at[1])) * flip;
  for (let i = 0; i < Math.abs(dx); i++) await press(dx > 0 ? "ArrowRight" : "ArrowLeft");
  for (let i = 0; i < Math.abs(dy); i++) await press(dy > 0 ? "ArrowUp" : "ArrowDown");
  expect(document.activeElement?.getAttribute("data-square")).toBe(square);
}

describe("64 squares that say what they hold", () => {
  it("are real buttons with a label each, in a grid of eight rows", async () => {
    await board();
    const cells = [...document.querySelectorAll<HTMLButtonElement>('[role="grid"] > [role="row"] > [role="gridcell"] > button')];
    expect(cells).toHaveLength(64);
    const chess = new Chess();
    const names = { k: "king", q: "queen", r: "rook", b: "bishop", n: "knight", p: "pawn" };
    expect(cells.map((c) => c.getAttribute("aria-label"))).toEqual(
      squaresFor("white").flat().map((square) => {
        const piece = chess.get(square);
        return `${square}, ${piece ? `${piece.color === "w" ? "white" : "black"} ${names[piece.type]}` : "empty"}`;
      })
    );
    expect(cell("e2").getAttribute("aria-label")).toBe("e2, white pawn");
    expect(cell("d8").getAttribute("aria-label")).toBe("d8, black queen");
    expect(cell("e4").getAttribute("aria-label")).toBe("e4, empty");
  });

  it("have one tab stop between them, and turn around for Black", async () => {
    await board({ orientation: "black" });
    expect(document.querySelectorAll('.cell[tabindex="0"]')).toHaveLength(1);
    const order = [...document.querySelectorAll("[data-square]")].map((c) => c.getAttribute("data-square"));
    expect([order[0], order[7], order[63]]).toEqual(["h1", "a1", "a8"]);
  });
});

describe("a whole game with the keyboard alone", () => {
  it.each(["white", "black"] as const)("plays scholar's mate with arrow keys and Enter, seen from %s", async (side) => {
    await show(<PracticeBoard note="Practice" />);
    if (side === "black") await click(button("Flip board"));
    // The board's single tab stop is where Tab would land.
    act(() => document.querySelector<HTMLButtonElement>('.cell[tabindex="0"]')?.focus());
    const said: string[] = [];
    for (const [from, to] of ["e2 e4", "e7 e5", "d1 h5", "b8 c6", "f1 c4", "g8 f6", "h5 f7"].map((m) => m.split(" "))) {
      await walkTo(from!, side);
      await press("Enter");
      expect(cell(from!).getAttribute("aria-pressed")).toBe("true");
      await walkTo(to!, side);
      await press("Enter");
      said.push(aloud());
    }
    expect(said).toEqual([
      "White pawn from e2 to e4.",
      "Black pawn from e7 to e5.",
      "White queen from d1 to h5.",
      "Black knight from b8 to c6.",
      "White bishop from f1 to c4.",
      "Black knight from g8 to f6.",
      "White queen takes pawn on f7. Checkmate.",
    ]);
    expect(notes("e8")).toContain("in check");
  });

  it("stops at the edges, jumps with Home and End, and lets go with Escape", async () => {
    await board();
    act(() => cell("a1").focus());
    await press("ArrowLeft");
    await press("ArrowDown");
    expect(document.activeElement).toBe(cell("a1"));
    await press("End");
    expect(document.activeElement).toBe(cell("h1"));
    await press("Home");
    await press("ArrowUp");
    await press(" ");
    expect(cell("a2").getAttribute("aria-pressed")).toBe("true");
    await press("Escape");
    expect(document.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
  });
});

describe("marks", () => {
  it("shows legal moves and captures as shapes, and says them", async () => {
    await board({ fen: "rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2" });
    await click(cell("e4"));
    expect([...document.querySelectorAll(".cell.move")].map((c) => c.getAttribute("data-square"))).toEqual(["e5"]);
    expect([...document.querySelectorAll(".cell.capture")].map((c) => c.getAttribute("data-square"))).toEqual(["d5"]);
    expect([notes("e5"), notes("d5"), notes("e6")]).toEqual(["legal move", "legal capture", ""]);
  });

  it("marks the last move on both of its squares", async () => {
    await board({ lastMove: { from: "e7", to: "e5" }, fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2" });
    expect([...document.querySelectorAll(".cell.last")].map((c) => c.getAttribute("data-square"))).toEqual(["e7", "e5"]);
    expect(notes("e5")).toBe("last move");
  });
});

describe("moving", () => {
  it("takes two clicks, and a second own piece changes the choice", async () => {
    const onMove = await board();
    await click(cell("e2"));
    await click(cell("d2"));
    expect(cell("d2").getAttribute("aria-pressed")).toBe("true");
    await click(cell("d4"));
    expect(onMove.mock.calls).toEqual([[{ from: "d2", to: "d4" }]]);
  });

  it("does nothing with the opponent's pieces, on the opponent's turn, or as a spectator", async () => {
    for (const props of [{ movable: "black" }, { movable: null }] as const) {
      const onMove = await board(props);
      for (const square of ["e2", "e4", "e7", "e5"]) await click(cell(square));
      expect(document.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
      expect(onMove).not.toHaveBeenCalled();
      await cleanUp();
    }
    const onMove = await board();
    await click(cell("e7"));
    expect(cell("e7").getAttribute("aria-pressed")).toBe("false");
    expect(onMove).not.toHaveBeenCalled();
  });

  const pointer = (target: Element, kind: string, square: string): Promise<void> => {
    const [x, y] = [FILES.indexOf(square[0]!) * 50 + 25, (8 - Number(square[1])) * 50 + 25];
    return act(async () => {
      target.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX: x, clientY: y }));
    });
  };
  const dragging = async (from: string, to: string) => {
    const grid = document.querySelector<HTMLElement>('[role="grid"]')!;
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 400, width: 400, height: 400, x: 0, y: 0 }) as DOMRect;
    await pointer(cell(from), "pointerdown", from);
    await pointer(grid, "pointermove", to);
    const lifted = document.querySelectorAll(".ghost").length;
    await pointer(grid, "pointerup", to);
    return lifted;
  };

  it("drags a piece, and puts it back when the square is wrong", async () => {
    const onMove = await board();
    expect(await dragging("g1", "f3")).toBe(1);
    expect(onMove.mock.calls).toEqual([[{ from: "g1", to: "f3" }]]);
    expect(await dragging("g1", "g4")).toBe(1);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".ghost")).toBeNull();
    expect(await dragging("e7", "e5")).toBe(0);
  });
});

describe("promotion", () => {
  const FEN = "8/4P1k1/8/8/8/8/8/4K3 w - - 0 1";

  it("asks for the piece in a dialog that keeps the focus", async () => {
    const onMove = await board({ fen: FEN });
    act(() => cell("e7").focus());
    await press("Enter");
    await walkTo("e8");
    await press("Enter");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-label")).toBe("White pawn reaches e8. Choose the new piece.");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(onMove).not.toHaveBeenCalled();
    const order = [document.activeElement?.getAttribute("aria-label")];
    for (const key of ["Tab", "ArrowRight", "ArrowRight", "Tab"]) {
      await press(key);
      order.push(document.activeElement?.getAttribute("aria-label"));
    }
    expect(order).toEqual(["queen", "rook", "bishop", "knight", "queen"]);
    await click(button("knight"));
    expect(onMove.mock.calls).toEqual([[{ from: "e7", to: "e8", promotion: "n" }]]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("takes the move back with Escape", async () => {
    const onMove = await board({ fen: FEN });
    await click(cell("e7"));
    await click(cell("e8"));
    await press("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(cell("e7"));
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("typed moves", () => {
  const read = (fen: string, typed: string) => {
    const result = readMove(new Chess(fen), typed);
    return result.ok ? `${result.move.from}${result.move.to}${result.move.promotion ?? ""}` : result.why;
  };
  const CASTLE = "r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1";
  const PROMOTE = "8/4P1k1/8/8/8/8/8/4K3 w - - 0 1";
  /** A pawn and a bishop can both take on b5. */
  const TWO = "4k3/8/8/1p6/P1B5/8/8/4K3 w - - 0 1";

  it.each([
    [STANDARD_FEN, "e4", "e2e4"],
    [STANDARD_FEN, " e2e4 ", "e2e4"],
    [STANDARD_FEN, "E2-E4", "e2e4"],
    [STANDARD_FEN, "Nf3", "g1f3"],
    [STANDARD_FEN, "nf3", "g1f3"],
    [CASTLE, "O-O", "e1g1"],
    [CASTLE, "0-0-0", "e1c1"],
    [CASTLE, "o-o", "e1g1"],
    [PROMOTE, "e8=Q", "e7e8q"],
    [PROMOTE, "e8n", "e7e8n"],
    [PROMOTE, "e7e8r", "e7e8r"],
    [TWO, "axb5", "a4b5"],
    [TWO, "Bxb5+", "c4b5"],
  ])("in %s reads %j as %s", (fen, typed, uci) => {
    expect(read(fen, typed)).toBe(uci);
  });

  it.each([
    [STANDARD_FEN, "", /^Type a move/],
    [STANDARD_FEN, "e5", /isn’t a legal move/],
    [STANDARD_FEN, "e2e5", /e2 to e5 isn’t a legal move/],
    [STANDARD_FEN, "hello", /isn’t a legal move/],
    [PROMOTE, "e8", /such as e8=/],
    [PROMOTE, "e7e8", /such as e7e8q/],
    ["4k3/8/8/8/8/8/3N3N/4K3 w - - 0 1", "Nf1", /^Nf1 could mean Ndf1 or Nhf1\. Type one of those\.$/],
  ])("in %s answers %j with what to do", (fen, typed, why) => {
    expect(read(fen, typed)).toMatch(why);
  });

  it("sends the move from the box, and explains a wrong one", async () => {
    const onMove = vi.fn();
    const host = await show(<MoveInput fen={STANDARD_FEN} disabled={false} onMove={onMove} />);
    const input = host.querySelector("input")!;
    await type(input, "e5");
    await submit(host.querySelector("form"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("e5 isn’t a legal move here.");
    await type(input, "Nc3");
    await submit(host.querySelector("form"));
    expect(onMove.mock.calls).toEqual([[{ from: "b1", to: "c3", promotion: undefined }]]);
    expect(input.value).toBe("");
  });
});

describe("moves aloud", () => {
  it.each([
    ["r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1", "O-O", "White castles kingside."],
    ["r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1", "O-O-O", "Black castles queenside."],
    ["4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2", "exd6", "White pawn takes pawn on d6 en passant."],
    ["3n2k1/4P3/8/8/8/8/8/4K3 w - - 0 1", "exd8=Q+", "White pawn takes knight on d8 and becomes a queen. Check."],
  ])("in %s says %s", (fen, san, said) => {
    const chess = new Chess(fen);
    expect(describeMove(chess.move(san), chess)).toBe(said);
  });

  it("follows a game move by move, and starts over when it changed", () => {
    const replay = new Replay();
    expect(replay.to(STANDARD_FEN, ["e2e4"])).toMatchObject({ ply: 1, said: "White pawn from e2 to e4." });
    const two = replay.to(STANDARD_FEN, ["e2e4", "e7e5"]);
    expect(two.ply).toBe(2);
    expect(replay.to(STANDARD_FEN, ["e2e4", "e7e5"])).toBe(two);
    // A move that the server refused is taken off again.
    expect(replay.to(STANDARD_FEN, ["e2e4"])).toMatchObject({ ply: 1, said: "White pawn from e2 to e4." });
    expect(replay.to(STANDARD_FEN, [])).toMatchObject({ ply: 0, fen: STANDARD_FEN, said: "" });
  });
});

it("keeps the practice board's moves on the page, with take back and reset", async () => {
  await show(<PracticeBoard note="Practice board. Nothing here is sent anywhere." />);
  await click(cell("e2"));
  await click(cell("e4"));
  await click(cell("e7"));
  await click(cell("e5"));
  await click(button("Take back"));
  expect(cell("e5").getAttribute("aria-label")).toBe("e5, empty");
  await click(button("Reset game"));
  await click(button("Reset"));
  expect(cell("e2").getAttribute("aria-label")).toBe("e2, white pawn");
  expect(text()).toContain("Nothing here is sent anywhere.");
});
