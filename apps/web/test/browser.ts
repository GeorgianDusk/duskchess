/**
 * The built app in a real Chromium, over the same fake game server and fake Dusk node as the jsdom tests. jsdom does
 * no layout, so only here can a test see a drawer that is cut off. The browser is the one the end-to-end tests pin
 * (`tests/e2e`), and nothing leaves this computer.
 */
import { DEFAULT_NODE_URL } from "@duskchess/escrow-client";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { build, type Rolldown } from "vite";
import { chainFetch, type FakeChain } from "../../../packages/escrow-client/test/chain.ts";
import { CONTRACT, STATUS } from "../../../packages/escrow-client/test/fixtures.ts";
import { contentSecurityPolicy } from "../../../services/game-server/src/site.ts";
import type { Browser, BrowserContext, Page } from "../../../node_modules/.pnpm/node_modules/playwright-core";
import { ApiError } from "../src/server/api";
import type { FakeServer, FakeSocket } from "./fake-server";

export type { Browser, Page };

const WEB = resolve(import.meta.dirname, "..");
/** Taken from the end-to-end tests, so this package needs no dependency of its own and both use one browser. */
const { chromium } = createRequire(resolve(WEB, "../../tests/e2e/package.json"))("@playwright/test") as typeof import("../../../node_modules/.pnpm/node_modules/playwright-core");
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Reads one file of the app, or null if it has none by that name. */
type Files = (name: string) => Uint8Array | null;

const onDisk =
  (folder: string): Files =>
  (name) => {
    try {
      return readFileSync(join(folder, name));
    } catch {
      return null;
    }
  };

/** A production build from the source as it is now, kept in memory, so `dist` stays what it was. */
async function built(): Promise<Files> {
  const before = { mode: process.env.NODE_ENV, contract: process.env.VITE_ESCROW_CONTRACT_ID };
  // Vitest says "test" here, which would put the development build of React in.
  Object.assign(process.env, { NODE_ENV: "production", VITE_ESCROW_CONTRACT_ID: CONTRACT });
  try {
    const { output } = (await build({ root: WEB, configFile: resolve(WEB, "vite.config.ts"), logLevel: "silent", build: { write: false } })) as Rolldown.RolldownOutput;
    const files = new Map(output.map((file) => [file.fileName, Buffer.from(file.type === "chunk" ? file.code : file.source)]));
    const shipped = onDisk(resolve(WEB, "public"));
    return (name) => files.get(name) ?? shipped(name);
  } finally {
    process.env.NODE_ENV = before.mode;
    if (before.contract === undefined) delete process.env.VITE_ESCROW_CONTRACT_ID;
    else process.env.VITE_ESCROW_CONTRACT_ID = before.contract;
  }
}

/** Serves the app the way the game server does: a page for every path without a file name, with `<base>` in it and the same policy. */
export async function serveApp(dist?: string): Promise<{ url: string; close(): void }> {
  const files = dist ? onDisk(dist) : await built();
  const server = createServer((request, reply) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const name = pathname.slice(1) || "index.html";
    const page = extname(name) === "" || name === "index.html";
    const file = files(page ? "index.html" : name);
    if (!file) return void reply.writeHead(404).end();
    const html = page ? Buffer.from(file).toString("utf8") : null;
    reply.writeHead(200, {
      "content-type": TYPES[page ? ".html" : extname(name)] ?? "application/octet-stream",
      ...(html === null ? {} : { "content-security-policy": contentSecurityPolicy(html) }),
    });
    reply.end(html?.replace("<head>", '<head><base href="/" />') ?? file);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), void server.close()) };
}

export const openBrowser = (): Promise<Browser> =>
  // No name resolves, so the browser can't leave this computer whatever a page asks for.
  chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"] });

export const SIZES = {
  laptop: { width: 1280, height: 720 },
  desktop: { width: 1440, height: 900 },
  wide: { width: 1920, height: 1080 },
  phone: { width: 360, height: 780 },
} as const;
export type Size = keyof typeof SIZES;

export type Visit = Readonly<{
  page: Page;
  context: BrowserContext;
  server: FakeServer;
  chain: FakeChain;
  /** Whatever the page or its console complained about. */
  problems: string[];
  /** What the wallet was asked to send. */
  sent: Record<string, unknown>[];
  close(): Promise<void>;
}>;

export type VisitOptions = Readonly<{
  url: string;
  path: string;
  size: Size;
  server: FakeServer;
  chain?: FakeChain;
  /** Connects a wallet that holds this account. */
  account?: string;
  /** What the wallet answers when it is asked to send. Without it, it never answers. */
  onSend?: () => { hash: string };
  /** What an earlier visit left in this browser. */
  stored?: Readonly<Record<string, string>>;
}>;

/** One person with a browser of their own. */
export async function visit(browser: Browser, options: VisitOptions): Promise<Visit> {
  const { url, path, size, server } = options;
  const phone = size === "phone";
  const context = await browser.newContext({ viewport: SIZES[size], ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const chain: FakeChain = options.chain ?? {
    chainId: 2,
    height: 1_010,
    escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: {} } },
    requests: [],
  };
  const sent: Record<string, unknown>[] = [];
  if (options.account) {
    await context.exposeBinding("__wallet", (_, params: Record<string, unknown>) => {
      sent.push(params);
      return options.onSend ? options.onSend() : new Promise(() => {});
    });
    await context.addInitScript(announceWallet, { account: options.account, nodeUrl: DEFAULT_NODE_URL });
  }

  if (options.stored) {
    await context.addInitScript((stored) => {
      for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
    }, options.stored);
  }

  const node = await chainFetch(chain);
  await context.route(
    (each) => each.hostname !== "127.0.0.1",
    async (route) => {
      const asked = route.request();
      const body = asked.postDataBuffer();
      const text = asked.url().includes("graphql");
      const reply = await node(asked.url(), { method: asked.method(), ...(body ? { body: text ? body.toString("utf8") : new Uint8Array(body) } : {}) });
      await route
        .fulfill({ status: reply.status, headers: { "access-control-allow-origin": "*" }, body: Buffer.from(await reply.arrayBuffer()) })
        // The page may be gone by now, and then nobody waits for this.
        .catch(() => {});
    }
  );
  await context.route(`${url}/api/**`, async (route) => {
    const asked = route.request();
    const where = new URL(asked.url()).pathname.slice("/api/".length).split("/");
    const json = (): never => asked.postDataJSON() as never;
    const answer = (): Promise<unknown> => {
      if (where[0] === "session") return server.api.session();
      if (where[0] === "profile") return server.api.updateProfile(json());
      if (where[0] === "invite") return server.api.invite(where[1]!);
      if (where[1] === "challenge") return server.api.challenge();
      if (where[1] === "verify") return server.api.verify(json());
      return where[2] === "record" ? server.api.record(where[1]!) : server.api.report(where[1]!);
    };
    const reply = await answer().then(
      (body) => ({ status: 200, json: body }),
      (error: unknown) => ({ status: 400, json: { error: error instanceof ApiError ? error.code : "INTERNAL" } })
    );
    await route.fulfill(reply).catch(() => {});
  });
  await context.routeWebSocket(`${url.replace("http", "ws")}/ws`, (route) => {
    const socket = new server.WebSocket(route.url()) as unknown as FakeSocket;
    socket.onmessage = ({ data }) => route.send(data);
    // 1006 can't be sent, only seen.
    socket.onclose = ({ code }) => void route.close({ code: code === 1006 ? 1001 : code });
    route.onMessage((data) => socket.send(String(data)));
    route.onClose(() => socket.close());
  });

  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) problems.push(`console: ${message.text()}`);
  });
  await page.goto(url + path);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { page, context, server, chain, problems, sent, close: () => context.close() };
}

/** Runs in the page before any of its own code: a wallet that is already connected to this site. */
function announceWallet({ account, nodeUrl }: { account: string; nodeUrl: string }): void {
  const profiles = [{ profileId: "p", account }];
  const node = { chainId: "dusk:2", nodeUrl };
  const provider = {
    isDusk: true,
    isAuthorized: true,
    chainId: node.chainId,
    node,
    profiles,
    on: () => {},
    off: () => {},
    async request({ method, params }: { method: string; params: unknown }): Promise<unknown> {
      if (method === "dusk_sendTransaction") return (window as unknown as { __wallet(params: unknown): Promise<unknown> }).__wallet(params);
      if (method === "dusk_chainId") return node.chainId;
      if (method === "dusk_profiles" || method === "dusk_requestProfiles") return profiles;
      if (method === "dusk_getCapabilities") return { provider: "test", ...node, methods: [] };
      return null;
    },
  };
  const info = { uuid: "test-wallet", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet.test" };
  const say = (): void => void window.dispatchEvent(new CustomEvent("dusk:announceProvider", { detail: { info, provider } }));
  window.addEventListener("dusk:requestProvider", say);
  say();
}

/**
 * What is wrong with where something floats: under the header, past an edge of the window, or cut off or covered by
 * anything else. The last is tried out point by point, so it doesn't matter what would cause it.
 */
export function floatProblems(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((which) => {
    const box = document.querySelector<HTMLElement>(which);
    if (!box) return [`${which} isn't there`];
    const { top, right, bottom, left, width, height } = box.getBoundingClientRect();
    const said = (what: string): string => `${which} ${what} (${[left, top, right, bottom].map(Math.round).join(" ")})`;
    const problems: string[] = [];
    const [w, h] = [document.documentElement.clientWidth, window.innerHeight];
    if (width < 1 || height < 1) return [said("has no size")];
    const header = document.querySelector("header")!.getBoundingClientRect().bottom;
    if (top < header) problems.push(said(`is under the header, which ends at ${Math.round(header)}`));
    if (top < 0) problems.push(said("starts above the window"));
    if (bottom > h + 0.5) problems.push(said(`ends below the window, at ${h}`));
    if (left < 0 || right > w + 0.5) problems.push(said(`leaves the window sideways, ${w} wide`));
    const hidden = new Set<string>();
    // A little inside the edge, and further in at the corners, which are round.
    for (const [x, y] of [0, 0.25, 0.5, 0.75, 1].flatMap((x) => [0, 0.25, 0.5, 0.75, 1].map((y) => [x, y] as const))) {
      const inset = x % 1 === 0 && y % 1 === 0 ? 6 : 2;
      const at = document.elementFromPoint(left + inset + x * (width - 2 * inset), top + inset + y * (height - 2 * inset));
      if (!at || !box.contains(at)) hidden.add(at ? `${at.tagName.toLowerCase()}.${at.getAttribute("class") ?? ""}` : "nothing");
    }
    if (hidden.size) problems.push(said(`is cut off or covered, and shows ${[...hidden].join(", ")} instead`));
    return problems;
  }, selector);
}

/** How far the page itself can be scrolled, in pixels. */
export const pageScroll = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => {
    const { scrollWidth, clientWidth, scrollHeight, clientHeight } = document.documentElement;
    return { x: scrollWidth - clientWidth, y: scrollHeight - clientHeight };
  });
