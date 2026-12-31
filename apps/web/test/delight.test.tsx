// @vitest-environment jsdom
/** What `lib/delight.ts` hears and does. How it looks, and that it is in nobody's way, is in `layout.test.ts`. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { practice } from "../src/board/practice-store";
import { CHEAT_ACCEPTED, LORE } from "../src/lib/delight";
import { chooseSiteTheme, SITE_THEMES } from "../src/lib/site-theme";
import { FakeServer, MATCH, matchView, SCHOLARS_MATE } from "./fake-server";
import { button, cell, cleanUp, click, countBoards, press, showApp, text, until } from "./render";

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await cleanUp();
});

const CODE = ["ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight", "b", "a"];
const enter = async (keys: readonly string[] = CODE): Promise<void> => {
  for (const key of keys) await press(key);
};
const find = (selector: string): HTMLElement => document.querySelector<HTMLElement>(selector)!;
const count = (selector: string): number => document.querySelectorAll(selector).length;
const toast = (): string => text(document.querySelector('.delight .toast[role="status"]') ?? document.createElement("p"));
const clickBrand = async (times: number): Promise<void> => {
  for (let i = 0; i < times; i++) await click(find(".top .brand"));
};
const wantNoMotion = (): void => void vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }));
const point = (type: string, target: Element, at: PointerEventInit = {}): boolean =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", ...at }));
const nextFrame = (): Promise<unknown> => new Promise((done) => requestAnimationFrame(done));

describe("the cheat code", () => {
  it("is accepted with a toast and a shimmer, which both go away by themselves", async () => {
    await showApp();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await enter(CODE.slice(0, -1));
    expect(toast()).toBe("");
    await enter(["A"]);
    expect(toast()).toBe(CHEAT_ACCEPTED);
    expect([...document.querySelectorAll(".shimmer")]).toEqual([find(".brand"), find(".hero h1")]);
    vi.advanceTimersByTime(4_000);
    expect(count(".toast, .shimmer")).toBe(0);
  });

  it("is heard on the practice page too, where the arrow keys go on stepping through the game", async () => {
    await showApp({ path: "/practice" });
    for (const [from, to] of [["e2", "e4"], ["e7", "e5"]] as const) practice.play({ from, to });
    await enter(CODE.slice(0, 5));
    expect(practice.snapshot().cursor).toBe(1);
    await enter(CODE.slice(5));
    expect(practice.snapshot().cursor).toBe(2);
    expect(toast()).toBe(CHEAT_ACCEPTED);
  });

  it.each([
    ["an input", ".move-input input"],
    ["a list to choose from", ".presets select"],
  ])("leaves whoever types in %s alone", async (_, field) => {
    await showApp({ path: "/practice" });
    find(field).focus();
    const kept = vi.fn();
    window.addEventListener("keydown", (event) => kept(event.defaultPrevented), { once: true });
    await enter();
    expect(toast()).toBe("");
    expect(kept).toHaveBeenCalledWith(false);
  });

  it("isn't accepted with a key too many, a key held down, or in another theme", async () => {
    await showApp();
    await enter([...CODE.slice(0, 8), "x", "b", "a"]);
    for (const key of CODE) document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, repeat: true }));
    chooseSiteTheme("classic");
    await enter();
    expect(toast()).toBe("");
  });
});

describe("five clicks on the name", () => {
  it.each(SITE_THEMES)("celebrate in $label", async ({ id }) => {
    chooseSiteTheme(id);
    await showApp();
    await clickBrand(4);
    expect([toast(), count(".burst.brand")]).toEqual(["", 0]);
    await clickBrand(1);
    expect([toast(), count(".burst.brand")]).toEqual([LORE[0], 1]);
    expect(find(".burst").getAttribute("aria-hidden")).toBe("true");
  });

  it("tell one line after the other, and one at a time", async () => {
    await showApp();
    const told: string[] = [];
    for (let i = 0; i <= LORE.length; i++) {
      await clickBrand(5);
      expect(count(".toast")).toBe(1);
      told.push(toast());
    }
    expect(told).toEqual([...LORE, LORE[0]]);
  });

  it("have to come within two and a half seconds", async () => {
    await showApp();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 8; i++) {
      await clickBrand(1);
      vi.advanceTimersByTime(700);
    }
    expect(toast()).toBe("");
  });
});

describe("the moon", () => {
  it("changes its colour and sends a star, and Play now goes on working", async () => {
    await showApp();
    const moon = find(".hero .moon");
    expect([moon.getAttribute("aria-hidden"), moon.tabIndex]).toEqual(["true", -1]);
    const tints: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      await click(moon);
      tints.push(moon.dataset.tint);
    }
    expect(tints).toEqual(["1", "2", "3", "0"]);
    expect(count(".hero-art > .shooting-star")).toBe(4);
    expect(document.querySelector(".create-pop")).toBeNull();
    await until(() => !button("Play now").disabled);
    await click(button("Play now"));
    expect(document.querySelector(".create-pop")).not.toBeNull();
  });
});

describe("whoever wants no motion", () => {
  it("gets the words and the colours, and nothing that moves", async () => {
    wantNoMotion();
    await showApp();
    await enter();
    expect(toast()).toBe(CHEAT_ACCEPTED);
    await clickBrand(5);
    expect(toast()).toBe(LORE[0]);
    await click(find(".moon"));
    expect(find(".moon").dataset.tint).toBe("1");
    chooseSiteTheme("hearth");
    await click(find(".practice-head h2"));
    chooseSiteTheme("obsidian");
    point("pointermove", find(".card"), { clientX: 40, clientY: 30 });
    await nextFrame();
    expect(find(".card").style.getPropertyValue("--mx")).toBe("");
    expect(count(".burst, .shooting-star, .shimmer")).toBe(0);
  });
});

describe("the pointer", () => {
  it.each(["obsidian", "grandmaster"] as const)("lights the card under it in %s, once for every frame, and draws no board again", async (id) => {
    chooseSiteTheme(id);
    await showApp();
    const drawn = countBoards();
    const card = find(".card");
    const place = vi.spyOn(card, "getBoundingClientRect");
    for (let x = 1; x <= 20; x++) point("pointermove", card.firstElementChild!, { clientX: x, clientY: 30 });
    await nextFrame();
    expect([card.style.getPropertyValue("--mx"), card.style.getPropertyValue("--my")]).toEqual(["20px", "30px"]);
    expect(place).toHaveBeenCalledTimes(1);
    expect(drawn()).toBe(0);
  });

  it("lights nothing under a finger, nor in a theme without a lamp", async () => {
    chooseSiteTheme("obsidian");
    await showApp();
    point("pointermove", find(".card"), { clientX: 5, pointerType: "touch" });
    chooseSiteTheme("arcade");
    point("pointermove", find(".card"), { clientX: 5 });
    await nextFrame();
    expect(find(".card").style.getPropertyValue("--mx")).toBe("");
  });

  it.each([
    ["the lobby", "/", ".practice-head .readout"],
    ["the practice page", "/practice", ".player:first-child .readout"],
    ["a game", `/play/${MATCH}`, ".player:first-child .readout"],
  ])("reads out its square above the board of %s in Tactical, and draws no board again", async (_, path, where) => {
    const server = new FakeServer();
    server.matches[MATCH] = matchView();
    await showApp({ path, server });
    await until(() => cell("e4"));
    const drawn = countBoards();
    point("pointerover", cell("e4"));
    expect(text(find(where))).toBe("");
    chooseSiteTheme("tactical");
    drawn();
    point("pointerover", cell("e4"));
    expect(text(find(where))).toBe("TGT [E4]");
    point("pointerover", cell("g8").querySelector("img")!);
    expect(text(find(where))).toBe("TGT [G8]");
    expect(drawn()).toBe(0);
    expect(find(where).getAttribute("aria-hidden")).toBe("true");
  });

  it("stirs the fire in Hearth from the bar above the board and from the name, but not from a control", async () => {
    chooseSiteTheme("hearth");
    await showApp();
    expect(count(".embers[aria-hidden=true] i")).toBe(12);
    await click(find(".practice-head h2"));
    expect(count(".burst.stoke")).toBe(1);
    await clickBrand(1);
    expect(count(".burst.stoke")).toBe(2);
    await click(button("Open full Practice board"));
    expect(count(".burst.stoke")).toBe(2);
  });
});

describe("a victory", () => {
  const live = { ply: 6, moves: SCHOLARS_MATE.slice(0, 6), clocks: { white: 90_000, black: 80_000, running: "white" as const } };
  const ended = (result: 1 | 2) => matchView({ phase: "ENDED", ply: 7, moves: SCHOLARS_MATE, end: { result, termination: 1, gameHash: "ab".repeat(32) } });
  const open = async (view: ReturnType<typeof matchView>): Promise<FakeServer> => {
    const server = new FakeServer();
    server.matches[MATCH] = view;
    await showApp({ path: `/play/${MATCH}`, server });
    await until(() => cell("e2"));
    return server;
  };

  it("is celebrated once, when a live game is won", async () => {
    const server = await open(matchView(live));
    expect(count(".burst")).toBe(0);
    await server.push("match.state", ended(1));
    expect(count(".burst.victory")).toBe(1);
    await server.push("match.state", ended(1));
    expect(count(".burst.victory")).toBe(1);
  });

  it("isn't when the game is lost, or was over before the page was opened", async () => {
    const server = await open(matchView(live));
    await server.push("match.state", ended(2));
    expect(text(find(".outcome"))).toContain("You lost");
    await cleanUp();
    await open(ended(1));
    expect(text(find(".outcome"))).toContain("You won");
    expect(count(".burst")).toBe(0);
  });

  it("is celebrated for a mate on the practice page, and not again on a walk through its moves", async () => {
    await showApp({ path: "/practice" });
    for (const square of ["f2", "f3", "e7", "e5", "g2", "g4", "d8"]) await click(cell(square));
    expect(count(".burst")).toBe(0);
    await click(cell("h4"));
    expect(text(find(".practice-status"))).toContain("Checkmate. Black wins.");
    expect(count(".burst.victory")).toBe(1);
    await click(button("Take back"));
    await click(button("Redo"));
    expect(text(find(".practice-status"))).toContain("Checkmate. Black wins.");
    expect(count(".burst.victory")).toBe(1);
  });
});

it("stops listening and leaves nothing behind when the app goes", async () => {
  await showApp();
  expect(count(".delight, .embers")).toBe(2);
  const { body } = document;
  const replace = vi.spyOn(body, "replaceChildren").mockImplementation(() => {});
  await cleanUp();
  expect(count(".delight, .embers")).toBe(0);
  await enter();
  expect(toast()).toBe("");
  replace.mockRestore();
});
