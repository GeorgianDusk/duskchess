/**
 * Everything that floats: where it goes, and how it goes away. It stands in the window itself (`position: fixed`), so
 * no scrolling box around its button can cut it off, and always between the header and the footer with its notice.
 * It isn't in the browser's own top layer, because the wallet's dialog isn't either and has to come out above it.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export type Edges = Readonly<{ top: number; right: number; bottom: number; left: number }>;
export type Align = "start" | "end";

/** Room to keep between something that floats and the edge of where it may be, in pixels. */
export const MARGIN = 8;
/** And between it and its button. */
export const GAP = 6;

/**
 * Below its button if it fits there, or else above it. When it fits on neither side, it goes to the roomier one and
 * covers the button. Whatever is still too tall scrolls inside `maxHeight`.
 */
export function placeBeside(
  anchor: Edges,
  size: Readonly<{ width: number; height: number }>,
  room: Edges,
  align: Align = "start"
): Readonly<{ left: number; top: number; maxHeight: number }> {
  const within = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, high));
  const below = room.bottom - anchor.bottom - GAP;
  const above = anchor.top - GAP - room.top;
  const wantedTop =
    size.height <= below
      ? anchor.bottom + GAP
      : size.height <= above
        ? anchor.top - GAP - size.height
        : below > above
          ? anchor.top - GAP
          : anchor.bottom + GAP - size.height;
  const top = within(wantedTop, room.top, room.bottom - size.height);

  const [start, end] = [anchor.left, anchor.right - size.width];
  const fits = (left: number): boolean => left >= room.left && left + size.width <= room.right;
  const wanted = align === "start" ? [start, end] : [end, start];
  const left = within(wanted.find(fits) ?? wanted[0]!, room.left, room.right - size.width);
  return { left, top, maxHeight: Math.max(0, room.bottom - top) };
}

/** The window, without the header and the footer as far as they are in view. */
function roomInWindow(): Edges {
  const edge = (name: string, side: "top" | "bottom"): number | undefined => document.querySelector(name)?.getBoundingClientRect()[side];
  return {
    top: Math.max(0, edge("header", "bottom") ?? 0) + MARGIN,
    bottom: Math.min(window.innerHeight, edge("footer", "top") ?? window.innerHeight) - MARGIN,
    left: MARGIN,
    right: document.documentElement.clientWidth - MARGIN,
  };
}

/** Where a wallet is connected. It opens a dialog of its own, over whatever else is open. */
const WALLET = "dusk-connect-button, [data-dusk-connect-modal]";
const walletIsAsking = (): boolean => Boolean(document.querySelector("[data-dusk-connect-modal]")?.shadowRoot?.childElementCount);

/**
 * Hears Escape, a click elsewhere and the focus moving elsewhere. `inside` names what doesn't count as elsewhere, and
 * the wallet never does. A press that began before this opened, or that scrolls the page, isn't a click elsewhere.
 */
export function useDismiss(open: boolean, inside: () => readonly (Element | null)[], onDismiss: (by: "escape" | "outside") => void): void {
  const latest = useRef({ inside, onDismiss });
  latest.current = { inside, onDismiss };
  useEffect(() => {
    if (!open) return;
    const elsewhere = ({ target }: Event): boolean =>
      target instanceof Element && !target.closest(WALLET) && !latest.current.inside().some((each) => each?.contains(target));
    let pressed = false;
    const onPress = (event: Event): void => void (pressed = elsewhere(event));
    const onClick = (event: Event): void => {
      if (pressed && elsewhere(event)) latest.current.onDismiss("outside");
      pressed = false;
    };
    const onFocus = (event: Event): void => {
      // A press on plain words inside gives the focus to the page around them. That isn't somewhere else.
      const around = latest.current.inside().some((each) => each !== null && event.target instanceof Element && event.target.contains(each));
      if (!around && elsewhere(event)) latest.current.onDismiss("outside");
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || walletIsAsking()) return;
      event.preventDefault();
      latest.current.onDismiss("escape");
    };
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
}

/** Keeps `box` beside `anchor` for as long as it is open, whatever scrolls or changes its size. The box needs the class `floating`. */
export function useFloating(open: boolean, anchor: RefObject<HTMLElement | null>, box: RefObject<HTMLElement | null>, align: Align = "start"): void {
  useLayoutEffect(() => {
    const [button, floating] = [anchor.current, box.current];
    if (!open || !button || !floating) return;
    const place = (): void => {
      // `scrollHeight` is the height it would like, also while `maxHeight` holds it back.
      const height = floating.scrollHeight + floating.offsetHeight - floating.clientHeight;
      const { left, top, maxHeight } = placeBeside(button.getBoundingClientRect(), { width: floating.offsetWidth, height }, roomInWindow(), align);
      floating.style.left = `${left}px`;
      floating.style.top = `${top}px`;
      floating.style.maxHeight = `${maxHeight}px`;
    };
    const onScroll = (event: Event): void => {
      if (!(event.target instanceof Node && floating.contains(event.target))) place();
    };
    place();
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    sizes?.observe(floating);
    // Its content may grow while `maxHeight` keeps its own size the same.
    for (const child of floating.children) sizes?.observe(child);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      sizes?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [open, anchor, box, align]);
}
