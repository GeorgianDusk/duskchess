/** How the boards look: seven sets of squares and six sets of pieces. The choice stays in this browser. */
import { useSyncExternalStore } from "react";
import type { SiteThemeId } from "../lib/site-theme";

export const LOOKS_KEY = "duskchess.board.v1";

export type BoardId = "arcade" | "green" | "walnut" | "cyber" | "tactical" | "dusk" | "midnight";
export type PieceSetId = "pixel" | "cburnett" | "chessnut" | "neon" | "spatial" | "fantasy";
export type Looks = Readonly<{ board: BoardId; pieces: PieceSetId }>;

/** The squares themselves are in `styles.css`, under `[data-board]`. */
export const BOARDS: readonly Readonly<{ id: BoardId; label: string }>[] = [
  { id: "arcade", label: "Retro Phosphor" },
  { id: "green", label: "Tournament Green" },
  { id: "walnut", label: "Classic Walnut" },
  { id: "cyber", label: "Neon Grid" },
  { id: "tactical", label: "Stealth Olive" },
  { id: "dusk", label: "Dusk Blue" },
  { id: "midnight", label: "Midnight Slate" },
];

export const PIECE_SETS: readonly Readonly<{ id: PieceSetId; label: string }>[] = [
  { id: "pixel", label: "Pixel ’96" },
  { id: "cburnett", label: "Classic" },
  { id: "chessnut", label: "Modern" },
  { id: "neon", label: "Cyber" },
  { id: "spatial", label: "Spatial" },
  { id: "fantasy", label: "Fantasy" },
];

/** What goes with each site theme. Choosing a theme sets these too, and either one can be changed after that. */
export const THEME_PAIRINGS: Readonly<Record<SiteThemeId, Looks>> = {
  arcade: { board: "arcade", pieces: "pixel" },
  classic: { board: "green", pieces: "cburnett" },
  obsidian: { board: "green", pieces: "chessnut" },
  hearth: { board: "walnut", pieces: "fantasy" },
  tactical: { board: "tactical", pieces: "neon" },
  cyber: { board: "cyber", pieces: "neon" },
  grandmaster: { board: "green", pieces: "cburnett" },
};

const DEFAULTS: Looks = { board: "arcade", pieces: "pixel" };

/** What an earlier visit left. Each half that isn't known falls back on its own. */
function saved(): Looks {
  try {
    const old = JSON.parse(localStorage.getItem(LOOKS_KEY) ?? "null") as Partial<Looks> | null;
    return {
      board: BOARDS.find(({ id }) => id === old?.board)?.id ?? DEFAULTS.board,
      pieces: PIECE_SETS.find(({ id }) => id === old?.pieces)?.id ?? DEFAULTS.pieces,
    };
  } catch {
    return DEFAULTS;
  }
}

let looks = saved();
const listeners = new Set<() => void>();

function show(next: Looks): void {
  if (next.board === looks.board && next.pieces === looks.pieces) return;
  looks = next;
  for (const listener of listeners) listener();
}

/** Applies to every board at once. */
export function chooseLooks(change: Partial<Looks>): void {
  const next = { ...looks, ...change };
  try {
    localStorage.setItem(LOOKS_KEY, JSON.stringify(next));
  } catch {
    // Storage may be full or switched off. The choice then lasts until the page is reloaded.
  }
  show(next);
}

/** Reads the storage again, as a reload would. */
export const restoreLooks = (): void => show(saved());

/** Another tab may change them too. */
const onStorage = (event: StorageEvent): void => {
  if (event.key === LOOKS_KEY || event.key === null) restoreLooks();
};

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export const useLooks = (): Looks => useSyncExternalStore(subscribe, () => looks);
