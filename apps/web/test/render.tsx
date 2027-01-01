/** Renders the app in jsdom over a fake game server and a fake Dusk node. Import it only from jsdom files. */
import { buildRegistry, type ContractRegistry } from "@duskchess/escrow-client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Chess } from "chess.js";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { App } from "../src/App";
import { practice } from "../src/board/practice-store";
import { restoreLooks } from "../src/board/theme";
import { ChainProvider, type ChainOverrides } from "../src/chain/context";
import { restoreSiteTheme } from "../src/lib/site-theme";
import { Connection } from "../src/server/connection";
import { ServerProvider } from "../src/server/context";
import { loadPages } from "../src/views/pages";
import { chainFetch, ORIGIN, type FakeChain } from "../../../packages/escrow-client/test/chain.ts";
import { CONTRACT, fakeWallet, STATUS } from "../../../packages/escrow-client/test/fixtures.ts";
import { FakeServer } from "./fake-server";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// As `main.tsx` does, and before anyone gets to click on a link. Before any test runs too: one that resets the modules
// would otherwise get pages with a second copy of everything they import.
await loadPages();

// Kept before any test fakes timers, so waiting for the driver and the hashes still takes real time.
const realTimeout = globalThis.setTimeout;
let root: Root | null = null;

/** The first script of the real `index.html`: it puts the theme on the page, and tells every relative address where the app lives. */
const setBase = new Function(
  /<script>([\s\S]*?)<\/script>/.exec(readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8"))![1]!
);
window.scrollTo = () => {};

export const REGISTRY: ContractRegistry = buildRegistry({ driverBase: "/drivers/", phase1ContractId: CONTRACT });

export async function show(node: ReactNode): Promise<HTMLElement> {
  const host = document.body.appendChild(document.createElement("div"));
  host.id = "root";
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

export async function cleanUp(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  sessionStorage.clear();
  practice.restore();
  localStorage.clear();
  restoreLooks();
  restoreSiteTheme();
  document.querySelector("base")?.remove();
  history.replaceState(null, "", "/");
}

/** Lets requests, driver loading and React settle until `done`. */
export async function until(done: () => unknown, what = String(done)): Promise<void> {
  // Shorter than a test may take, so a failure says what never happened.
  const giveUp = performance.now() + 3_000;
  while (!done() && performance.now() < giveUp) await act(async () => new Promise((r) => realTimeout(r, 5)));
  if (!done()) throw new Error(`Never happened: ${what}\n${document.body.textContent}`);
}

/** A few turns of the event loop, to show that something does not happen. */
export const settle = (): Promise<void> => act(async () => new Promise((r) => realTimeout(r, 60)));

export const fakeChain = (change: Partial<FakeChain> = {}): FakeChain => ({
  chainId: 2,
  height: 1_010,
  escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: {} } },
  requests: [],
  ...change,
});

/** Holds back the answer to a request until this resolves. If it rejects, the request fails. */
export type Hold = (url: URL) => Promise<void> | undefined;

export async function heldFetch(chain: FakeChain, hold?: Hold): Promise<typeof fetch> {
  const answer = await chainFetch(chain);
  return async (input, init) => {
    await hold?.(new URL(input instanceof Request ? input.url : String(input), ORIGIN));
    return answer(input, init);
  };
}

/** The page asks the node again as soon as someone comes back to it. */
export const pollNow = (): Promise<void> => act(async () => void document.dispatchEvent(new Event("visibilitychange")));

export type Setup = {
  path?: string;
  server?: FakeServer;
  chain?: FakeChain;
  hold?: Hold | undefined;
  wallet?: ReturnType<typeof fakeWallet>;
  registry?: ContractRegistry;
};

export async function showApp(setup: Setup = {}): Promise<{ host: HTMLElement; server: FakeServer; chain: FakeChain }> {
  const { path = "/", server = new FakeServer(), chain = fakeChain(), registry = REGISTRY } = setup;
  history.replaceState(null, "", path);
  setBase();
  const connection = new Connection({ root: new URL("/", location.href), api: server.api, WebSocket: server.WebSocket });
  const overrides: ChainOverrides = { registry, fetch: await heldFetch(chain, setup.hold), ...(setup.wallet ? { wallet: setup.wallet.wallet } : {}) };
  const host = await show(
    <ChainProvider overrides={overrides}>
      <ServerProvider connection={connection}>
        <App />
      </ServerProvider>
    </ChainProvider>
  );
  await until(() => server.socket !== null, "the socket opens");
  return { host, server, chain };
}

// ---------------------------------------------------------------- finding and doing

export const text = (node: ParentNode | null = document): string =>
  ((node as HTMLElement | null)?.textContent ?? (node === document ? document.body.textContent : "") ?? "").replace(/\s+/g, " ");

export function button(name: string | RegExp, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll("button")].filter((b) => {
    const label = b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "";
    return typeof name === "string" ? label === name || b.textContent?.trim() === name : name.test(label);
  });
  if (found.length !== 1) throw new Error(`${found.length} buttons are called ${name}: ${text(within as HTMLElement).slice(0, 400)}`);
  return found[0]!;
}
export const hasButton = (name: string): boolean =>
  [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);

export const click = (element: Element): Promise<void> => act(async () => (element as HTMLElement).click());

/** Counts how often a board is drawn, since the last time this was asked. Drawing one looks at the piece on every square. */
export function countBoards(): () => number {
  const { get } = Chess.prototype;
  let looks = 0;
  vi.spyOn(Chess.prototype, "get").mockImplementation(function (this: Chess, square) {
    looks++;
    return get.call(this, square);
  });
  return () => {
    const boards = looks / 64;
    looks = 0;
    return boards;
  };
}

/** A press and then the click that comes of it, the way a mouse or a finger does it. */
export const pressOn = (element: Element): Promise<void> =>
  act(async () => {
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    (element as HTMLElement).click();
  });

export function radio(name: string): HTMLInputElement {
  const label = [...document.querySelectorAll("label")].find((l) => l.textContent?.trim().startsWith(name));
  const input = label?.querySelector<HTMLInputElement>("input");
  if (!input) throw new Error(`no choice is called ${name}`);
  return input;
}

/** A tab by its label, whatever count stands beside it. */
export function tab(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].filter((t) => t.firstChild?.textContent === name);
  if (found.length !== 1) throw new Error(`${found.length} tabs are called ${name}`);
  return found[0]!;
}

export async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export const press = (key: string): Promise<void> =>
  act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

export async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
export const submit = (form: Element | null): Promise<void> =>
  act(async () => void form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

export const cell = (square: string, within: ParentNode = document): HTMLButtonElement =>
  within.querySelector<HTMLButtonElement>(`[data-square="${square}"]`)!;
