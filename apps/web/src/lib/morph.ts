/** Grows the practice board into its own page and back, where the browser can (`view-transition-name` in the styles). */
import { flushSync } from "react-dom";
import { navigate, type Route } from "./route";

let running = false;

/** True while a page appears inside a view transition, which then needs no entrance of its own. */
export const isMorphing = (): boolean => running;

export function morphTo(route: Exclude<Route, { name: "not_found" }>): void {
  // A second click before the first page change is done would put the page in the history twice.
  if (running) return;
  const go = (): void => {
    flushSync(() => navigate(route));
    // The control that was pressed is gone, so the focus goes to the new page and not to nowhere.
    document.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
  };
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  if (still || typeof document.startViewTransition !== "function") return go();
  running = true;
  const transition = document.startViewTransition(go);
  const done = (): void => void (running = false);
  transition.updateCallbackDone.then(done, done);
  // The browser may skip the animation, for example in a hidden tab. The page has changed all the same.
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
}
