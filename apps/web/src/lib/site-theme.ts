/**
 * How the whole site looks: seven themes, all of them dark (DC-02, DC-16). The choice stays in this browser. It knows no
 * board, no chess and no server, because the recovery page uses it too.
 */
import { useSyncExternalStore } from "react";

export const SITE_THEME_KEY = "duskchess.theme.v1";

export type SiteThemeId = "arcade" | "classic" | "obsidian" | "hearth" | "tactical" | "cyber" | "grandmaster";

export const DEFAULT_SITE_THEME: SiteThemeId = "arcade";

/** The looks themselves are in `styles.css`, under `[data-theme]`. The first script in `index.html` has the same ids. */
export const SITE_THEMES: readonly Readonly<{ id: SiteThemeId; label: string; tagline: string }>[] = [
  { id: "arcade", label: "Arcade ’96", tagline: "Retro game, modern polish" },
  { id: "classic", label: "Classic", tagline: "Timeless dark chess green" },
  { id: "obsidian", label: "Obsidian", tagline: "Smoked glass & platinum" },
  { id: "hearth", label: "Hearth & Timber", tagline: "Warm oak & glowing embers" },
  { id: "tactical", label: "Tactical", tagline: "Stealth strategy HUD" },
  { id: "cyber", label: "Midnight Cyber", tagline: "Neon dusk arena" },
  { id: "grandmaster", label: "Grandmaster", tagline: "Walnut & brushed brass" },
];

/** What an earlier visit left, or the default for anything that isn't known. */
function saved(): SiteThemeId {
  try {
    const old = localStorage.getItem(SITE_THEME_KEY);
    return SITE_THEMES.find(({ id }) => id === old)?.id ?? DEFAULT_SITE_THEME;
  } catch {
    return DEFAULT_SITE_THEME;
  }
}

let theme = saved();
const listeners = new Set<() => void>();

function show(next: SiteThemeId): void {
  const page = document.documentElement;
  page.dataset.theme = next;
  // The bar that a phone's browser draws around the page.
  const colour = getComputedStyle(page).getPropertyValue("--bg").trim();
  if (colour) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colour);
  if (next === theme) return;
  theme = next;
  for (const listener of listeners) listener();
}

/** Applies to the whole page at once. */
export function chooseSiteTheme(next: SiteThemeId): void {
  try {
    localStorage.setItem(SITE_THEME_KEY, next);
  } catch {
    // Storage may be full or switched off. The choice then lasts until the page is reloaded.
  }
  show(next);
}

/** Reads the storage and applies what it says. Both pages do this before they draw anything. */
export const restoreSiteTheme = (): void => show(saved());

// Another tab may change it too, and every page follows, whether or not it shows the choice.
if (typeof window !== "undefined") {
  window.addEventListener("storage", ({ key }) => {
    if (key === SITE_THEME_KEY || key === null) restoreSiteTheme();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const useSiteTheme = (): SiteThemeId => useSyncExternalStore(subscribe, () => theme);
