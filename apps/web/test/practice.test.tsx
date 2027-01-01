// @vitest-environment jsdom
/** The practice game: one store behind two boards, pieces that slide the right way, and the full page's tools. */
import { STANDARD_FEN } from "@duskchess/game-record";
import axe from "axe-core";
import { Chess } from "chess.js";
import { act, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Board } from "../src/board/Board";
import { hasSaneCounters } from "../src/board/position";
import { ENDGAMES, materialOf, OPENINGS, pgnOf, practice, PRACTICE_KEY, readFen, statusOf } from "../src/board/practice-store";
import { squaresOfUci, type Square } from "../src/board/position";
import { PracticeBoard } from "../src/board/PracticeBoard";
import { FakeServer, MATCH, matchView, seek } from "./fake-server";
import { button, cell, choose, cleanUp, click, hasButton, press, pressOn, settle, show, showApp, submit, tab, text, type, until } from "./render";

afterEach(async () => {
  await cleanUp();
  delete (document as Partial<Document>).startViewTransition;
  vi.unstubAllGlobals();
});

const play = (...moves: string[]): void => {
  for (const uci of moves) practice.play({ ...squaresOfUci(uci), promotion: uci[4] as "q" | undefined });
};
const now = () => {
  const { startFen, moves, cursor, orientation, showHints, anim } = practice.snapshot();
  return { startFen, moves, cursor, orientation, showHints, anim: anim && `${anim.from}>${anim.to}` };
};
const fen = (): string => practice.snapshot().steps[practice.snapshot().cursor]!.fen;
/** Every sliding piece, as the square it is on and how many squares away it starts. */
const slides = (): string[] =>
  [...document.querySelectorAll<HTMLElement>(".piece.arrives")].map(
    (piece) =>
      `${piece.closest("[data-square]")?.getAttribute("data-square")} from ${piece.style.getPropertyValue("--dx")},${piece.style.getPropertyValue("--dy")}`
  );
const pageButton = (name: string): HTMLButtonElement => button(name, document.querySelector(".practice-actions")!);
const presets = (): HTMLSelectElement => document.querySelector<HTMLSelectElement>(".presets select")!;
const preset = (name: string): Promise<void> => choose(presets(), name);
const keyOn = (target: EventTarget, key: string): Promise<void> =>
  act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const openPage = async (server = new FakeServer()) => {
  const shown = await showApp({ path: "/practice", server });
  await until(() => cell("e2"));
  return shown;
};
const taken = (side: "white" | "black"): string => text(document.querySelector(`[data-side="${side}"] .captured`));

describe("which piece slides", () => {
  const AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
  const E4 = { from: "e2", to: "e4" } as const;

  it("is the last move without the prop, nothing with null, and the named one otherwise", async () => {
    await show(<Board fen={AFTER_E4} orientation="white" lastMove={E4} movable={null} />);
    expect(slides()).toEqual(["e4 from 0%,200%"]);
    await cleanUp();
    await show(<Board fen={AFTER_E4} orientation="white" lastMove={E4} animateMove={null} movable={null} />);
    expect(slides()).toEqual([]);
    expect(document.querySelectorAll(".cell.last")).toHaveLength(2);
    await cleanUp();
    await show(<Board fen={STANDARD_FEN} orientation="black" lastMove={null} animateMove={{ from: "e4", to: "e2" }} movable={null} />);
    expect(slides()).toEqual(["e2 from 0%,200%"]);
  });

  it("is the piece that was taken back, and not the move before it", async () => {
    await openPage();
    act(() => play("e2e4", "e7e5", "g1f3"));
    expect(slides()).toEqual(["f3 from 100%,200%"]);
    await click(button("Take back"));
    expect(now()).toMatchObject({ cursor: 2, anim: "f3>g1" });
    // The knight goes home from f3. The pawn on e5 made the last move, and stays where it is.
    expect(slides()).toEqual(["g1 from -100%,-200%"]);
    expect([...document.querySelectorAll(".cell.last")].map((c) => c.getAttribute("data-square"))).toEqual(["e7", "e5"]);
    await click(button("Redo"));
    expect(slides()).toEqual(["f3 from 100%,200%"]);
  });

  it("is none after a reset, a jump, a preset or a turn of the board", async () => {
    await openPage();
    for (const change of [() => practice.reset(), () => practice.goTo(0), () => practice.flip(), () => practice.loadPreset(STANDARD_FEN, ["d2d4"])]) {
      act(() => play("e2e4", "e7e5", "g1f3"));
      expect(slides()).toHaveLength(1);
      act(change);
      expect(slides()).toEqual([]);
      act(() => practice.resetToStandard());
    }
  });

  it("isn't one that was dropped by hand, until that move is taken back or played again", async () => {
    await show(<StrictMode><PracticeOnly /></StrictMode>);
    const grid = document.querySelector<HTMLElement>('[role="grid"]')!;
    grid.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 400, width: 400, height: 400, x: 0, y: 0 }) as DOMRect;
    const pointer = (target: Element, kind: string, square: string): Promise<void> => {
      const [x, y] = ["abcdefgh".indexOf(square[0]!) * 50 + 25, (8 - Number(square[1])) * 50 + 25];
      return act(async () => void target.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX: x, clientY: y })));
    };
    await pointer(cell("e2"), "pointerdown", "e2");
    await pointer(grid, "pointermove", "e4");
    await pointer(grid, "pointerup", "e4");
    expect(now().moves).toEqual(["e2e4"]);
    expect(slides()).toEqual([]);
    // Drawing the same position again must not start the slide late.
    await act(async () => cell("d7").focus());
    act(() => practice.toggleHints());
    expect(slides()).toEqual([]);
    await click(button("Take back"));
    expect(slides()).toEqual(["e2 from 0%,-200%"]);
    await click(button("Redo"));
    expect(slides()).toEqual(["e4 from 0%,200%"]);
  });
});

const PracticeOnly = () => <PracticeBoard note="Practice" />;

describe("the store", () => {
  it("steps back and forward, and a new move replaces what was taken back", () => {
    play("e2e4", "e7e5", "g1f3");
    practice.takeBack();
    practice.takeBack();
    expect(now()).toMatchObject({ moves: ["e2e4", "e7e5", "g1f3"], cursor: 1, anim: "e5>e7" });
    practice.redo();
    expect(now()).toMatchObject({ cursor: 2, anim: "e7>e5" });
    practice.goTo(0);
    expect(now()).toMatchObject({ cursor: 0, anim: null });
    practice.goTo(1);
    expect(now()).toMatchObject({ cursor: 1, anim: "e2>e4" });
    play("c7c5");
    expect(now()).toMatchObject({ moves: ["e2e4", "c7c5"], cursor: 2, anim: "c7>c5" });
    practice.redo();
    practice.goTo(99);
    expect(now().cursor).toBe(2);
  });

  it("ignores a move that isn't legal, such as the second of two quick clicks", () => {
    play("e2e4", "e2e4", "e7e4");
    expect(now().moves).toEqual(["e2e4"]);
  });

  it("resets to the loaded position, and to the standard one when asked", () => {
    const rook = ENDGAMES[0]!.fen;
    expect(practice.loadFen(`  ${rook} `)).toEqual({ ok: true, fen: rook });
    play("a1a5");
    practice.reset();
    expect(now()).toMatchObject({ startFen: rook, moves: [], cursor: 0, anim: null });
    practice.resetToStandard();
    expect(now().startFen).toBe(STANDARD_FEN);
  });

  it("outlives a reload in this tab, without replaying the slide", () => {
    play("e2e4", "e7e5", "g1f3");
    practice.takeBack();
    practice.flip();
    practice.toggleHints();
    const before = now();
    practice.restore();
    expect(now()).toEqual({ ...before, anim: null });
    expect(fen()).toContain(" w KQkq ");
  });

  it.each([
    "not json",
    "null",
    "[]",
    JSON.stringify({ startFen: STANDARD_FEN, moves: ["e2e5"], cursor: 1 }),
    JSON.stringify({ startFen: "nonsense", moves: [], cursor: 0 }),
    JSON.stringify({ startFen: STANDARD_FEN, moves: [7], cursor: 0 }),
  ])("starts afresh from %s in the storage", (stored) => {
    play("e2e4");
    sessionStorage.setItem(PRACTICE_KEY, stored);
    practice.restore();
    expect(now()).toMatchObject({ startFen: STANDARD_FEN, moves: [], cursor: 0 });
  });

  it("goes on without a storage", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    play("e2e4");
    expect(now().moves).toEqual(["e2e4"]);
  });

  it("has presets that are all legal", () => {
    for (const { name, fen: start, moves } of [...OPENINGS, ...ENDGAMES]) {
      expect(readFen(start), name).toEqual({ ok: true, fen: start });
      expect(practice.loadPreset(start, moves), name).toBe(true);
      expect(now().cursor, name).toBe(moves?.length ?? 0);
    }
    const before = now();
    expect(practice.loadPreset(STANDARD_FEN, ["e2e5"])).toBe(false);
    expect(now()).toEqual(before);
  });
});

describe("FENs", () => {
  it.each([
    ["", /Paste a position first/],
    ["hello", /six space-delimited fields/],
    ["8/8/8/8/8/8/8/8 w - - 0 1", /king/],
    ["rnbqkbnr/pppppppp/9/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", /too many squares/],
    ["4k3/8/8/8/8/8/8/4RK2 w - - 0 1", /the other king is in check/],
    ["4k3/8/8/8/8/8/8/4K3 w - - 0 99999999999999999999", /move counters are too high/],
    ["4k3/8/8/8/8/8/8/4K3 w - - 99999999999999999999 1", /move counters are too high/],
    ["4k3/8/8/8/8/8/8/4K3 w - - 0 10000", /move counters are too high/],
    [`4k3/8/8/8/8/8/8/4K3 w - - 0 ${"9".repeat(400)}`, /move counters are too high/],
  ])("refuses %j", (typed, why) => {
    const read = readFen(typed);
    expect(read.ok ? read.fen : read.why).toMatch(why);
  });

  it("takes counters up to 9999, and judges only the counters", () => {
    const highest = "4k3/8/8/8/8/8/8/4K3 w - - 9999 9999";
    expect(readFen(highest)).toEqual({ ok: true, fen: highest });
    expect([highest, STANDARD_FEN, "4k3/8/8/8/8/8/8/4K3 w - -", " 4k3/8/8/8/8/8/8/4K3  w - - 0 1 "].map(hasSaneCounters)).toEqual([true, true, true, true]);
    expect(["0 10000", "10000 1", `0 ${"9".repeat(400)}`, "0 x"].map((counters) => hasSaneCounters(`4k3/8/8/8/8/8/8/4K3 w - - ${counters}`))).toEqual([false, false, false, false]);
  });

  it("fills in counters, and drops castling and en passant that can't be", () => {
    expect(readFen("4k3/8/8/8/8/8/8/4K2R w KQkq")).toEqual({ ok: true, fen: "4k3/8/8/8/8/8/8/4K2R w K - 0 1" });
    expect(readFen("4k3/8/8/4P3/8/8/8/4K3 w - d6 0 1")).toEqual({ ok: true, fen: "4k3/8/8/4P3/8/8/8/4K3 w - - 0 1" });
    expect(readFen("4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2")).toEqual({ ok: true, fen: "4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2" });
  });
});

describe("how a game stands", () => {
  const status = (): string => statusOf(practice.snapshot()).text;
  it.each([
    ["7k/5Q2/6K1/8/8/8/8/8 b - - 0 1", "Stalemate. The game is a draw.", true],
    ["7k/6Q1/6K1/8/8/8/8/8 b - - 0 1", "Checkmate. White wins.", true],
    ["8/8/4k3/8/8/4K3/8/8 w - - 0 1", "Draw. Neither side can checkmate.", true],
    ["4k3/8/8/8/8/8/8/R3K3 w - - 100 80", "Draw by the 50-move rule.", true],
    ["4k3/8/8/8/8/8/4R3/4K3 b - - 0 1", "Check. Black to move.", false],
  ])("in %s is %s", (start, said, over) => {
    practice.loadFen(start);
    expect(statusOf(practice.snapshot())).toEqual({ text: said, over });
  });

  it("knows a position that came up three times", () => {
    const round = ["g1f3", "g8f6", "f3g1", "f6g8"];
    play(...round);
    expect(status()).toBe("White to move");
    play(...round);
    expect(status()).toBe("Draw by threefold repetition.");
    practice.takeBack();
    expect(status()).toBe("Black to move");
  });

  it("counts captures by side up to the move on the board, and the lead from the pieces that are left", () => {
    play("e2e4", "d7d5", "e4d5", "d8d5", "b1c3", "d5g2", "f1g2");
    expect(materialOf(practice.snapshot())).toEqual({ taken: { white: ["q", "p"], black: ["p", "p"] }, lead: 8 });
    practice.takeBack();
    expect(materialOf(practice.snapshot())).toEqual({ taken: { white: ["p"], black: ["p", "p"] }, lead: -1 });
    practice.loadFen("8/4P1k1/8/8/8/8/8/4K3 w - - 0 1");
    play("e7e8q");
    expect(materialOf(practice.snapshot())).toEqual({ taken: { white: [], black: [] }, lead: 9 });
  });

  it("writes a PGN that chess.js reads back, with the result and a custom start", () => {
    play("f2f3", "e7e5", "g2g4", "d8h4");
    practice.takeBack();
    const pgn = pgnOf(practice.snapshot());
    expect(pgn).toContain('[Result "0-1"]');
    expect(pgn).toContain("1. f3 e5 2. g4 Qh4# 0-1");
    practice.loadFen("4k3/8/8/8/8/8/4P3/4K3 b - - 0 9");
    play("e8e7", "e2e4");
    const custom = pgnOf(practice.snapshot());
    const read = new Chess();
    read.loadPgn(custom);
    expect(read.fen()).toBe(fen());
    expect(custom).toContain('[Result "*"]');
  });
});

describe("from the lobby to the full board", () => {
  const playInLobby = async () => {
    await until(() => cell("e2"));
    for (const square of ["e2", "e4", "e7", "e5", "g1", "f3"]) await click(cell(square));
    await click(button("Take back"));
    await click(button("Flip board"));
  };

  it("carries the moves, the redo and the orientation there and back", async () => {
    await showApp();
    await playInLobby();
    const before = now();
    expect(before).toMatchObject({ moves: ["e2e4", "e7e5", "g1f3"], cursor: 2, orientation: "black" });
    await click(button("Open full Practice board"));
    expect(location.pathname).toBe("/practice");
    expect(document.title).toBe("Practice · Dusk.Chess");
    expect(document.querySelector('nav[aria-label="Main"] [aria-current="page"]')?.textContent).toBe("Practice");
    expect(now()).toEqual(before);
    expect(document.querySelector("[data-square]")?.getAttribute("data-square")).toBe("h1");
    expect(cell("e5").getAttribute("aria-label")).toBe("e5, black pawn");
    expect(cell("g1").getAttribute("aria-label")).toBe("g1, white knight");
    // The page is new, but the last slide happened in the lobby.
    expect(slides()).toEqual([]);
    expect(document.activeElement).toBe(document.querySelector("main"));
    expect(document.querySelector(".practice-page.enters")).not.toBeNull();
    await click(button("Redo"));
    expect(cell("f3").getAttribute("aria-label")).toBe("f3, white knight");
    await click([...document.querySelectorAll("a")].find((a) => a.textContent === "Back to lobby")!);
    expect(location.pathname).toBe("/");
    expect(cell("f3").getAttribute("aria-label")).toBe("f3, white knight");
  });

  const fakeTransition = () => {
    const started: (() => void)[] = [];
    const start = vi.fn((update: () => void) => {
      const updated = new Promise<void>((done) => started.push(() => (update(), done())));
      return { updateCallbackDone: updated, ready: Promise.reject(new Error("skipped")), finished: updated };
    });
    Object.assign(document, { startViewTransition: start });
    return { start, run: () => act(async () => started.shift()?.()) };
  };

  it("grows in a view transition, once for a double click, without a second entrance", async () => {
    await showApp();
    await until(() => cell("e2"));
    const { start, run } = fakeTransition();
    const entries = history.length;
    const expand = button("Open full Practice board");
    await click(expand);
    await click(expand);
    expect(start).toHaveBeenCalledTimes(1);
    expect(location.pathname).toBe("/");
    await run();
    expect(location.pathname).toBe("/practice");
    expect(history.length).toBe(entries + 1);
    expect(document.querySelector(".practice-page")).not.toBeNull();
    expect(document.querySelector(".practice-page.enters")).toBeNull();
  });

  it("skips the view transition for someone who asked for less motion", async () => {
    await showApp();
    await until(() => cell("e2"));
    const { start } = fakeTransition();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    await click(button("Open full Practice board"));
    expect(start).not.toHaveBeenCalled();
    expect(location.pathname).toBe("/practice");
  });

  it("resets a loaded position to the standard start from the lobby as well", async () => {
    act(() => void practice.loadFen(ENDGAMES[1]!.fen));
    await showApp();
    await until(() => cell("b8"));
    expect(hasButton("Standard start")).toBe(false);
    await click(button("Reset game"));
    expect(now().startFen).toBe(ENDGAMES[1]!.fen);
    await click(button("Reset"));
    expect(now().startFen).toBe(STANDARD_FEN);
    expect(button("Reset game").disabled).toBe(true);
  });
});

describe("the question before a reset", () => {
  const question = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const ask = async (): Promise<void> => {
    act(() => pageButton("Reset game").focus());
    await click(pageButton("Reset game"));
  };
  const openLucena = async (): Promise<void> => {
    await openPage();
    expect(pageButton("Reset game").disabled).toBe(true);
    await preset("Lucena Position");
    expect(now()).toMatchObject({ moves: [], startFen: ENDGAMES[1]!.fen });
  };

  it("comes up beside the button for an endgame without a move, and covers nothing else", async () => {
    await openLucena();
    const reset = pageButton("Reset game");
    expect(reset.disabled).toBe(false);
    expect(reset.getAttribute("aria-expanded")).toBe("false");
    await ask();
    expect(question()!.parentElement).toBe(reset.parentElement);
    expect(text(question())).toBe("Reset to standard start?ResetCancel");
    expect(question()!.hasAttribute("aria-modal")).toBe(false);
    expect(reset.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button("Cancel"));
    expect(now().startFen).toBe(ENDGAMES[1]!.fen);
    const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
    expect(violations.map((v) => v.id)).toEqual([]);
  });

  it("goes back to the standard start on Reset, and hands the focus to a button that still works", async () => {
    await openLucena();
    await ask();
    await click(button("Reset"));
    expect(now()).toMatchObject({ startFen: STANDARD_FEN, moves: [], cursor: 0 });
    expect(question()).toBeNull();
    expect(pageButton("Reset game").disabled).toBe(true);
    expect(document.activeElement).toBe(pageButton("Flip board"));
  });

  it.each<[string, () => Promise<void>, boolean]>([
    ["Cancel", () => click(button("Cancel")), true],
    ["Escape", () => press("Escape"), true],
    ["the same button again", () => click(pageButton("Reset game")), true],
    ["a click elsewhere", () => pressOn(cell("e4")), false],
    ["the focus moving on", () => act(async () => pageButton("Flip board").focus()), false],
  ])("goes away with %s and changes nothing", async (_, dismiss, focusReturns) => {
    await openPage();
    act(() => void practice.loadPreset(ENDGAMES[0]!.fen, ["a1a5"]));
    const before = now();
    await ask();
    expect(question()).not.toBeNull();
    await dismiss();
    expect(question()).toBeNull();
    expect(now()).toEqual(before);
    if (focusReturns) expect(document.activeElement).toBe(pageButton("Reset game"));
    else expect(document.activeElement).not.toBe(pageButton("Reset game"));
  });

  it("stays for a click inside it, and keeps the arrow keys from stepping through the game", async () => {
    await openPage();
    await preset("Italian Game");
    await ask();
    await pressOn(question()!.querySelector("p")!);
    for (const key of ["ArrowLeft", "Home"]) await press(key);
    expect(question()).not.toBeNull();
    expect(now().cursor).toBe(5);
  });

  it("stays for a finger that scrolls the page, which is no click", async () => {
    await openLucena();
    await ask();
    await act(async () => void cell("e4").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 })));
    await act(async () => void cell("e4").dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 })));
    expect(question()).not.toBeNull();
  });
});

describe("the practice page", () => {
  it("has its openings and endgames in one list, which names the one on the board", async () => {
    await openPage();
    const groups = [...presets().querySelectorAll("optgroup")].map((group) => [group.label, [...group.querySelectorAll("option")].map((o) => o.value)]);
    expect(groups).toEqual([
      ["Openings", OPENINGS.map(({ name }) => name)],
      ["Endgames", ENDGAMES.map(({ name }) => name)],
    ]);
    expect(presets().value).toBe("Standard start");
    await preset("Italian Game");
    expect(now()).toMatchObject({ moves: ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4"], cursor: 5 });
    expect(presets().value).toBe("Italian Game");
    act(() => play("f8c5"));
    expect(presets().value).toBe("");
    // The same one again starts it over.
    await preset("Italian Game");
    expect(now().moves).toHaveLength(5);
    expect(document.querySelectorAll(".presets button")).toHaveLength(0);
  });

  it("has one row of icons, each with a name and a tooltip", async () => {
    await openPage();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".practice-actions > button, .practice-actions > .reset > button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "First position", "Take back", "Redo", "Last position", "Flip board", "Legal move hints", "Reset game",
    ]);
    for (const each of buttons) {
      expect(each.title).not.toBe("");
      expect(each.textContent).toBe("");
      expect(each.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("walks its two tabs with the arrow keys, without stepping through the game", async () => {
    await openPage();
    await preset("Italian Game");
    expect(tab("Moves").getAttribute("aria-selected")).toBe("true");
    act(() => tab("Moves").focus());
    await press("ArrowRight");
    expect(document.activeElement).toBe(tab("Position & PGN"));
    expect(document.querySelector('[role="tabpanel"]')?.getAttribute("aria-label")).toBe("Position & PGN");
    expect(document.querySelector(".practice-moves")).toBeNull();
    await press("ArrowRight");
    expect(document.activeElement).toBe(tab("Moves"));
    expect(now().cursor).toBe(5);
  });

  it("is in the menu between Play and Refunds", async () => {
    await openPage();
    const links = [...document.querySelectorAll('nav[aria-label="Main"] a')];
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Play", "./"],
      ["Practice", "practice"],
      ["Refunds", "recover"],
    ]);
  });

  it("takes someone to their game as soon as an opponent sits down", async () => {
    const server = new FakeServer();
    server.lobby.seeks = [seek(1)];
    await openPage(server);
    server.matches[MATCH] = matchView();
    await server.push("match.state", matchView());
    await until(() => location.pathname === `/play/${MATCH}`);
  });

  it("sends nothing to the server", async () => {
    const { server } = await openPage();
    await settle();
    const before = server.received.length;
    for (const square of ["e2", "e4", "e7", "e5"]) await click(cell(square));
    await preset("Italian Game");
    await settle();
    expect(server.received).toHaveLength(before);
  });

  it("lists the moves in pairs, jumps to the one that is clicked, and marks it", async () => {
    await openPage();
    expect(text()).toContain("No moves yet.");
    await preset("Ruy Lopez");
    const rows = () => [...document.querySelectorAll(".practice-moves li")].map((li) => text(li));
    const active = () => [...document.querySelectorAll(".practice-moves [aria-current]")].map((b) => b.getAttribute("aria-label"));
    expect(rows()).toEqual(["1.e4e5", "2.Nf3Nc6", "3.Bb5"]);
    expect(active()).toEqual(["3. Bb5"]);
    await click(button("1… e5"));
    expect(now().cursor).toBe(2);
    expect(active()).toEqual(["1… e5"]);
    expect(rows()).toHaveLength(3);
    expect(document.querySelectorAll('.practice-moves [tabindex="0"]')).toHaveLength(1);
    for (const [name, cursor] of [["First position", 0], ["Redo", 1], ["Last position", 5], ["Take back", 4]] as const) {
      await click(button(name));
      expect(now().cursor, name).toBe(cursor);
    }
  });

  it("numbers a game that Black begins", async () => {
    act(() => void practice.loadFen("4k3/8/8/8/8/8/4P3/4K3 b - - 0 9"));
    act(() => play("e8e7", "e2e4", "e7e6"));
    await openPage();
    expect([...document.querySelectorAll(".practice-moves li")].map((li) => text(li))).toEqual(["9.…Ke7", "10.e4Ke6"]);
    await click(button("9… Ke7"));
    expect(now().cursor).toBe(1);
  });

  it("steps through the game with the arrow keys, but not from a text field", async () => {
    await openPage();
    await preset("Italian Game");
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    const seen: number[] = [];
    for (const key of ["ArrowLeft", "ArrowLeft", "ArrowRight", "Home", "End"]) {
      await keyOn(document.body, key);
      seen.push(now().cursor);
    }
    expect(seen).toEqual([4, 3, 4, 0, 5]);
    for (const input of document.querySelectorAll("input")) await keyOn(input, "ArrowLeft");
    await act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true })));
    expect(now().cursor).toBe(5);
    // Inside the list the focus goes along.
    act(() => button("3. Bc4").focus());
    await press("ArrowLeft");
    expect(document.activeElement).toBe(button("2… Nc6"));
  });

  it("leaves the arrows on the board to the squares, until the board is used with a pointer", async () => {
    await openPage();
    act(() => play("e2e4", "e7e5"));
    act(() => cell("e4").focus());
    await press("ArrowLeft");
    expect(document.activeElement).toBe(cell("d4"));
    expect(now().cursor).toBe(2);
    await act(async () => void cell("d4").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 })));
    await press("ArrowLeft");
    expect(document.activeElement).toBe(cell("d4"));
    expect(now().cursor).toBe(1);
    await press("Tab");
    await press("ArrowLeft");
    expect(document.activeElement).toBe(cell("c4"));
    expect(now().cursor).toBe(1);
  });

  it("shows what each side has taken and who is ahead", async () => {
    await openPage();
    expect(taken("white") + taken("black")).toBe("");
    act(() => play("e2e4", "d7d5", "e4d5", "d8d5", "b1c3", "d5g2", "f1g2"));
    expect(taken("white")).toBe("has taken 1 queen, 1 pawnahead by +8");
    expect(taken("black")).toBe("has taken 2 pawns");
    const icons = [...document.querySelectorAll<HTMLImageElement>('[data-side="white"] .captured img')].map((img) => img.getAttribute("src"));
    expect(icons.map((src) => src?.split("/").at(-1))).toEqual(["bQ.svg", "bP.svg"]);
  });

  it("says that a game is over, and starts it again with one click", async () => {
    await openPage();
    const banner = () => document.querySelector(".practice-status")!;
    act(() => play("f2f3", "e7e5", "g2g4"));
    expect(text(banner())).toBe("Black to move");
    act(() => play("d8h4"));
    expect(text(banner())).toBe("Checkmate. Black wins.Reset game");
    await click(button("Reset game", banner()));
    expect(now()).toMatchObject({ startFen: STANDARD_FEN, moves: [], cursor: 0 });
    expect(text(banner())).toBe("White to move");
    expect(pageButton("Reset game").disabled).toBe(true);
  });

  it("loads a preset and a FEN, and explains a FEN that is wrong", async () => {
    await openPage();
    await preset("Lucena Position");
    expect(cell("b7").getAttribute("aria-label")).toBe("b7, white pawn");
    await click(tab("Position & PGN"));
    const form = [...document.querySelectorAll("form")].find((f) => f.textContent?.includes("Load a position (FEN)"))!;
    const input = form.querySelector("input")!;
    await type(input, "8/8/8 w");
    await submit(form);
    expect(text(form.querySelector('[role="alert"]'))).toMatch(/^This isn’t a valid FEN: .+\.$/);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(cell("b7").getAttribute("aria-label")).toBe("b7, white pawn");
    await type(input, ENDGAMES[0]!.fen);
    await submit(form);
    expect(text(form.querySelector('[role="alert"]'))).toBe("");
    expect(input.value).toBe("");
    expect(fen()).toBe(ENDGAMES[0]!.fen);
    expect(cell("a1").getAttribute("aria-label")).toBe("a1, white rook");
  });

  it("copies the position on the board and the whole game", async () => {
    const writeText = vi.fn(async (_: string) => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    await openPage();
    await preset("Sicilian Defense");
    await click(button("Take back"));
    await click(tab("Position & PGN"));
    await click(button("Copy FEN"));
    await click(button("Copy PGN"));
    expect(writeText.mock.calls[0]![0]).toBe(fen());
    expect(writeText.mock.calls[1]![0]).toMatch(/\[Event "Dusk.Chess practice"\][\s\S]*1\. e4 c5 \*$/);
  });

  it("plays a typed move", async () => {
    await openPage();
    const form = document.querySelector(".move-input")!;
    await type(form.querySelector("input")!, "Nf3");
    await submit(form);
    expect(now().moves).toEqual(["g1f3"]);
  });

  it("hides the hints and still plays the move", async () => {
    await openPage();
    await click(cell("e2"));
    expect(document.querySelectorAll(".cell.move")).toHaveLength(2);
    const toggle = pageButton("Legal move hints");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelectorAll(".cell.move, .cell.capture")).toHaveLength(0);
    expect(cell("e4" as Square).getAttribute("aria-describedby")).toBeNull();
    await click(cell("e4"));
    expect(now().moves).toEqual(["e2e4"]);
  });

  it("has no serious accessibility problem in the middle of a game, after it, or with a wrong FEN", async () => {
    await openPage();
    const problems = async () =>
      (await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } })).violations.map((v) => `${v.impact}: ${v.id}`);
    act(() => play("e2e4", "d7d5", "e4d5", "d8d5"));
    expect(await problems()).toEqual([]);
    act(() => void practice.loadPreset(STANDARD_FEN, ["f2f3", "e7e5", "g2g4", "d8h4"]));
    await click(tab("Position & PGN"));
    const form = [...document.querySelectorAll("form")].find((f) => f.textContent?.includes("Load a position (FEN)"))!;
    await submit(form);
    expect(await problems()).toEqual([]);
  });
});
