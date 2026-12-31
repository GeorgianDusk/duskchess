/**
 * What answers the pointer in each theme, and what is hidden for whoever goes looking. It knows no board, no chess and no
 * server. It listens to the whole page from outside React and writes straight to the elements, so nothing is ever drawn
 * again for it, a board or a clock least of all. What it all looks like is in `styles.css`.
 */
import { useEffect, useRef, type RefObject } from "react";

const CHEAT = "ArrowUp ArrowUp ArrowDown ArrowDown ArrowLeft ArrowRight ArrowLeft ArrowRight b a";
const CHEAT_KEYS = CHEAT.split(" ").length;
export const CHEAT_ACCEPTED = "CHEAT CODE ACCEPTED · +0 ELO, +100 STYLE";

export const LORE = [
  "Never play f3.",
  "Knight on the rim is dim.",
  "En passant is forced (not really).",
  "When you see a good move, look for a better one.",
  "Castle early, claim often.",
] as const;
const LORE_CLICKS = 5;
const LORE_WITHIN_MS = 2_500;

/** As it is, mint, rose, and once in a while a blue one. */
const MOONS = 4;

/** How long each may stay. The animations in the styles end by then. */
const TOAST_MS = 3_600;
const BURST_MS = 1_300;
const STAR_MS = 1_000;
const SHIMMER_MS = 1_600;

const TYPING = "input, textarea, select, [contenteditable]";
/** What a cursor lights up, in the two themes with a lamp. */
const POLISHED = ".card, .lobby-board";
/** What stands right above a board, without the controls in it. */
const BOARD_HEADER = ".practice-head, .game-board > .player:first-child";

const theme = (): string | undefined => document.documentElement.dataset.theme;
const wantsNoMotion = (): boolean => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const closest = (target: EventTarget | null | undefined, selector: string): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>(selector) : null;

/** Lies over the page and lets every click through. It is there while `startDelight` runs. */
let layer: HTMLElement | null = null;

function showFor(ms: number, element: HTMLElement, within: HTMLElement | null = layer): void {
  within?.append(element);
  setTimeout(() => element.remove(), ms);
}

/** The styles give every spark a way of its own, by its number `--i` and by `--r`, which is spread evenly from 0 to 1. */
function sparks(className: string, count: number): HTMLElement {
  const box = document.createElement("div");
  box.className = className;
  box.setAttribute("aria-hidden", "true");
  for (let i = 0; i < count; i++) {
    const { style } = box.appendChild(document.createElement("i"));
    style.setProperty("--i", String(i));
    style.setProperty("--r", ((i * 0.618) % 1).toFixed(3));
  }
  return box;
}

/** Sparks around an element, in the way of the theme. */
function burst(from: Element, kind: "brand" | "stoke" | "victory", count = 16): void {
  if (wantsNoMotion()) return;
  const { left, top, width, height } = from.getBoundingClientRect();
  const box = sparks(`burst ${kind}`, count);
  Object.assign(box.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  showFor(BURST_MS, box);
}

function toast(words: string): void {
  layer?.querySelector(".toast")?.remove();
  const note = document.createElement("p");
  note.className = "toast";
  note.setAttribute("role", "status");
  note.textContent = words;
  showFor(TOAST_MS, note);
}

/** Another colour for the moon, and a star that falls past it. */
function wish(moon: HTMLElement): void {
  moon.dataset.tint = String((Number(moon.dataset.tint ?? 0) + 1) % MOONS);
  if (wantsNoMotion()) return;
  const star = document.createElement("i");
  star.className = "shooting-star";
  showFor(STAR_MS, star, moon.parentElement?.querySelector<HTMLElement>(".hero-art"));
}

function shimmer(): void {
  if (wantsNoMotion()) return;
  for (const words of document.querySelectorAll(".top .brand, .hero h1")) {
    words.classList.add("shimmer");
    setTimeout(() => words.classList.remove("shimmer"), SHIMMER_MS);
  }
}

/** Starts to listen, and gives back what stops it. */
export function startDelight(): () => void {
  const stop = new AbortController();
  const { signal } = stop;

  layer = document.body.appendChild(document.createElement("div"));
  layer.className = "delight";
  // Shown in one theme only, so in the others there is nothing to animate.
  const embers = document.body.appendChild(sparks("embers", 12));

  let keys: string[] = [];
  const onKey = (event: KeyboardEvent): void => {
    if (theme() !== "arcade" || event.repeat || closest(event.composedPath()[0], TYPING)) return;
    keys = [...keys, event.key.length === 1 ? event.key.toLowerCase() : event.key].slice(-CHEAT_KEYS);
    if (keys.join(" ") !== CHEAT) return;
    keys = [];
    toast(CHEAT_ACCEPTED);
    shimmer();
  };

  let clicks: number[] = [];
  let told = 0;
  const onClick = ({ target }: Event): void => {
    const brand = closest(target, ".top .brand");
    if (brand) {
      const now = Date.now();
      clicks = [...clicks.filter((at) => now - at <= LORE_WITHIN_MS), now];
      if (clicks.length === LORE_CLICKS) {
        clicks = [];
        burst(brand, "brand");
        return toast(LORE[told++ % LORE.length]!);
      }
    }
    if (theme() === "hearth") {
      const hearth = brand ?? (closest(target, "a, button") ? null : closest(target, BOARD_HEADER));
      if (hearth) burst(hearth, "stoke", 10);
    } else if (theme() === "arcade") {
      const moon = closest(target, ".moon");
      if (moon) wish(moon);
    }
  };

  // At most once for every picture the browser draws, however often the pointer reports.
  let frame = 0;
  let pointer: PointerEvent | null = null;
  const shine = (): void => {
    frame = 0;
    const card = closest(pointer?.target, POLISHED);
    if (!pointer || !card || wantsNoMotion()) return;
    const { left, top } = card.getBoundingClientRect();
    card.style.setProperty("--mx", `${Math.round(pointer.clientX - left)}px`);
    card.style.setProperty("--my", `${Math.round(pointer.clientY - top)}px`);
  };
  const onMove = (event: PointerEvent): void => {
    if (event.pointerType === "touch" || (theme() !== "obsidian" && theme() !== "grandmaster")) return;
    pointer = event;
    frame ||= requestAnimationFrame(shine);
  };

  /** The styles show the readout only while the board is pointed at, so it never has to be emptied. */
  const onOver = ({ target, pointerType }: PointerEvent): void => {
    if (theme() !== "tactical" || pointerType === "touch") return;
    const square = closest(target, "[data-square]");
    const readout = square?.closest(".practice, .game-board")?.querySelector(".readout");
    if (square && readout) readout.textContent = `TGT [${square.dataset.square!.toUpperCase()}]`;
  };

  // On the way down, because the practice page keeps the arrow keys to itself after that.
  window.addEventListener("keydown", onKey, { capture: true, signal });
  document.addEventListener("click", onClick, { signal });
  document.addEventListener("pointermove", onMove, { passive: true, signal });
  document.addEventListener("pointerover", onOver, { passive: true, signal });
  return () => {
    stop.abort();
    cancelAnimationFrame(frame);
    layer?.remove();
    layer = null;
    embers.remove();
  };
}

/**
 * Sparks over the header that tells of a victory. `victory` names it, and is null as long as there is none. Each one counts
 * once, and one that was there before the page doesn't, so neither a reload nor a walk through the moves repeats it.
 */
export function useVictory<T>(victory: T | null): RefObject<HTMLDivElement | null> {
  const header = useRef<HTMLDivElement>(null);
  const seen = useRef(victory);
  useEffect(() => {
    if (victory === null || victory === seen.current) return;
    seen.current = victory;
    if (header.current) burst(header.current, "victory");
  }, [victory]);
  return header;
}
