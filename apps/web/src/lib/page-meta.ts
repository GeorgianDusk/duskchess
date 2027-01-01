/**
 * What a tab, a bookmark and a search engine call each page. `index.html` carries the lobby's words for readers that
 * run no scripts, and `guards.test.ts` keeps the two the same.
 */
import { hrefOf, type Route } from "./route";

/** Where the app is published. Search engines want whole addresses, whatever host or folder this copy runs on. */
export const SITE = "https://duskchess.com/";

type Meta = Readonly<{ title: string; description: string }>;

export const PAGE_META: Readonly<Record<Route["name"], Meta>> = {
  home: {
    title: "Dusk.Chess — Play Chess Free or 1v1 for $DUSK",
    description: "Play casual chess free, or challenge a friend 1v1 for $DUSK. The winner takes both entries, with no Dusk.Chess fee. On Dusk Testnet.",
  },
  practice: {
    title: "Practice · Dusk.Chess",
    description: "Try chess openings and endgames on a free practice board. Step through the moves and copy the PGN. No wallet needed.",
  },
  profile: {
    title: "Profile · Dusk.Chess",
    description: "Choose your Dusk.Chess name and avatar, then mix seven dark themes, seven boards and six piece sets.",
  },
  licences: {
    title: "Licences · Dusk.Chess",
    description: "The open-source work inside Dusk.Chess: its chess pieces, typefaces and libraries, who made them and their licences.",
  },
  recover: {
    title: "Get your $DUSK back · Dusk.Chess",
    description: "Match stopped early or didn't pay out? Claim your entry or prize with your Dusk Wallet.",
  },
  join: {
    title: "Join a game · Dusk.Chess",
    description: "You are invited to a game of chess on Dusk.Chess.",
  },
  play: {
    // Until the game is there. Then `Play.tsx` says whose turn it is.
    title: "Game · Dusk.Chess",
    description: "A game of chess on Dusk.Chess.",
  },
  watch: {
    title: "Watch · Dusk.Chess",
    description: "Watch a live game of chess on Dusk.Chess, shown with a short delay.",
  },
  not_found: {
    title: "Not found · Dusk.Chess",
    description: "There is no page at this address on Dusk.Chess.",
  },
};

/** The pages that are the same for everyone. Games, invites and someone's own money don't belong in a search. */
const PUBLIC: readonly Route["name"][] = ["home", "practice", "profile", "licences"];

export const robotsOf = (name: Route["name"]): string => (PUBLIC.includes(name) ? "index, follow, max-image-preview:large" : "noindex, nofollow");

/** The one in the page's head, or a new one. */
function inHead(tag: "meta" | "link", key: string, name: string): HTMLElement {
  const found = document.head.querySelector<HTMLElement>(`${tag}[${key}="${name}"]`);
  if (found) return found;
  const made = document.createElement(tag);
  made.setAttribute(key, name);
  return document.head.appendChild(made);
}

export function describePage(route: Route): void {
  const { title, description } = PAGE_META[route.name];
  document.title = title;
  inHead("meta", "name", "description").setAttribute("content", description);
  inHead("meta", "name", "robots").setAttribute("content", robotsOf(route.name));
  // An address that leads nowhere has no better one.
  if (route.name === "not_found") document.head.querySelector('link[rel="canonical"]')?.remove();
  else inHead("link", "rel", "canonical").setAttribute("href", new URL(hrefOf(route), SITE).href);
}
