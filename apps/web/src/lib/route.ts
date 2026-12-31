/**
 * Pages are paths below the app's own folder, such as `/join/7K3M9QXR2T`. A `#/join/…` link means the same
 * page, for static hosts that can't serve one file for every path.
 */
import { normalizeInviteCode } from "@duskchess/protocol";
import { useSyncExternalStore } from "react";

export type Route =
  | Readonly<{ name: "home" }>
  | Readonly<{ name: "join"; code: string }>
  | Readonly<{ name: "play"; matchId: string }>
  | Readonly<{ name: "watch"; matchId: string }>
  | Readonly<{ name: "practice" }>
  | Readonly<{ name: "profile" }>
  | Readonly<{ name: "recover" }>
  | Readonly<{ name: "licences" }>
  | Readonly<{ name: "not_found" }>;

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

function fromPath(path: string): Route {
  const clean = path.replace(/^\/+|\/+$/g, "");
  if (clean === "" || clean === "index.html") return { name: "home" };
  if (clean === "practice" || clean === "profile" || clean === "recover" || clean === "licences") return { name: clean };
  const game = new RegExp(`^(play|watch)/(${UUID})$`, "i").exec(clean);
  if (game) return { name: game[1]!.toLowerCase() as "play" | "watch", matchId: game[2]!.toLowerCase() };
  const code = /^join\/([^/]+)$/.exec(clean)?.[1];
  const invite = code ? normalizeInviteCode(safeDecode(code)) : null;
  return invite ? { name: "join", code: invite } : { name: "not_found" };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
}

/** `root` is the folder the app lives in, with a slash on both ends. */
export function parseRoute(location: { pathname: string; hash: string }, root: string): Route {
  if (location.hash.startsWith("#/")) return fromPath(location.hash.slice(1));
  return fromPath(location.pathname.startsWith(root) ? location.pathname.slice(root.length) : location.pathname);
}

/** Set by the first script in `index.html`, so it is right on every page of the app. */
export const appRoot = (): URL => new URL("./", document.baseURI);

/** Relative to the app's folder. */
export function hrefOf(route: Exclude<Route, { name: "not_found" }>): string {
  switch (route.name) {
    case "home":
      return "./";
    case "join":
      return `join/${route.code}`;
    case "play":
    case "watch":
      return `${route.name}/${route.matchId}`;
    default:
      return route.name;
  }
}

/** The full address to send to someone else. */
export const inviteUrl = (code: string, root: URL = appRoot()): string => new URL(hrefOf({ name: "join", code }), root).href;

const MOVED = "duskchess:moved";

export function navigate(route: Exclude<Route, { name: "not_found" }>, options: { replace?: boolean } = {}): void {
  history[options.replace ? "replaceState" : "pushState"](null, "", new URL(hrefOf(route), appRoot()));
  window.dispatchEvent(new Event(MOVED));
  window.scrollTo?.(0, 0);
}

function subscribe(notify: () => void): () => void {
  const events = [MOVED, "popstate", "hashchange"];
  for (const event of events) window.addEventListener(event, notify);
  return () => {
    for (const event of events) window.removeEventListener(event, notify);
  };
}

export function useRoute(): Route {
  const at = useSyncExternalStore(subscribe, () => `${location.pathname}\n${location.hash}`);
  const [pathname = "/", hash = ""] = at.split("\n");
  return parseRoute({ pathname, hash }, appRoot().pathname);
}
