/** One person: a browser context of their own, perhaps a wallet, and what they can see and do on the page. */
import { serverMessage, type Color, type ServerMessage } from "@duskchess/protocol";
import { expect, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { FROM_PAGE } from "./node.ts";
import { PUBLIC_NODE, type TestWallet } from "./wallet.ts";

/** DC-16 amendment. Written out here so a change in the app shows up. */
export const DISCLAIMER =
  "Dusk.Chess is an independent app built on Dusk. Not an official Dusk product. Testnet only (dusk:2): test-DUSK has no value.";

/** A page with its styles in any theme (DC-16): opaque, and red, green and blue all below 40 of 255. No light page is. */
export const DARK = /^rgb\((?:[1-3]?\d, ){2}[1-3]?\d\)$/;

const DEVICES = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
} as const;
export type Device = keyof typeof DEVICES;

/** What a browser says by itself when a server is down. Tests take servers down. */
const NETWORK_NOISE = /Failed to load resource|WebSocket connection to|net::ERR_/;
/**
 * A known flaw of the app, and harmless: on `/join/…` and `/play/…` the browser looks ahead and asks for the page's
 * files before the first script has set `<base>`. Those requests miss, and then the right ones follow.
 * `expectDarkWithDisclaimer` on such a page proves that the style sheet did arrive.
 */
const LOOKED_AHEAD = /^Refused to apply style from 'http:\/\/127\.0\.0\.1:\d+\/(?:join|play|watch)\/assets\/[\w-]+\.css'/;

export type SocketSeen = { closed: number | null };
/** Keeps the close code of every socket the page opens. The sockets themselves stay the browser's own. */
function watchSockets(): void {
  const seen: SocketSeen[] = [];
  Object.assign(window, { __e2eSockets: seen });
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const entry: SocketSeen = { closed: null };
      seen.push(entry);
      this.addEventListener("close", (event) => (entry.closed = event.code));
    }
  };
}

export class Player {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly wallet: TestWallet | null;
  readonly device: Device;
  /** Everything the game server sent to this page, across reloads. */
  readonly received: ServerMessage[] = [];
  /** Every address the page asked for. */
  readonly requested: URL[] = [];
  readonly problems: string[] = [];

  private constructor(context: BrowserContext, page: Page, device: Device, wallet: TestWallet | null) {
    this.context = context;
    this.page = page;
    this.device = device;
    this.wallet = wallet;
  }

  static async open(browser: Browser, options: { device: Device; wallet: TestWallet | null; nodeUrl: string }): Promise<Player> {
    // A visitor whose system is set to light still has to get the dark theme (DC-02).
    const context = await browser.newContext({ ...DEVICES[options.device], colorScheme: "light" });
    await context.addInitScript(watchSockets);
    await options.wallet?.installIn(context);
    const player = new Player(context, await context.newPage(), options.device, options.wallet);
    await player.#answerForTheNode(options.nodeUrl);
    player.#listen();
    return player;
  }

  /** The page is built for the public node. Its requests end here, and the test's node answers them. */
  async #answerForTheNode(nodeUrl: string): Promise<void> {
    await this.context.route(
      (url) => /^https?:$/.test(url.protocol) && url.hostname !== "127.0.0.1",
      async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== PUBLIC_NODE) {
          this.problems.push(`the page asked for ${url.href}`);
          return route.abort();
        }
        const body = request.postDataBuffer();
        const reply = await fetch(`${nodeUrl}${url.pathname}`, { method: request.method(), headers: { [FROM_PAGE]: "1" }, ...(body ? { body: new Uint8Array(body) } : {}) });
        // The page may have been closed or reloaded in the meantime, and then nobody waits for this.
        await route
          .fulfill({
            status: reply.status,
            contentType: reply.headers.get("content-type") ?? "application/octet-stream",
            headers: { "access-control-allow-origin": "*" },
            body: Buffer.from(await reply.arrayBuffer()),
          })
          .catch(() => {});
      }
    );
  }

  #listen(): void {
    const { page } = this;
    page.on("pageerror", (error) => this.problems.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      const known = [NETWORK_NOISE, LOOKED_AHEAD].some((pattern) => pattern.test(message.text()));
      if (message.type() === "error" && !known) this.problems.push(`console: ${message.text()}`);
    });
    page.on("request", (request) => this.requested.push(new URL(request.url())));
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        const parsed = serverMessage.safeParse(JSON.parse(String(payload)));
        if (parsed.success) this.received.push(parsed.data);
        else this.problems.push(`the server sent something outside the protocol: ${String(payload).slice(0, 200)}`);
      })
    );
  }

  // ---------------------------------------------------------------- the page

  goto = async (url: string): Promise<void> => void (await this.page.goto(url));
  reload = async (): Promise<void> => void (await this.page.reload());
  button = (name: string | RegExp): Locator => this.page.getByRole("button", { name, exact: typeof name === "string" });
  press = (target: Locator): Promise<void> => (this.device === "phone" ? target.tap() : target.click());
  sockets = (): Promise<SocketSeen[]> => this.page.evaluate(() => (window as unknown as { __e2eSockets: SocketSeen[] }).__e2eSockets);

  async expectDarkWithDisclaimer(): Promise<void> {
    const look = await this.page.evaluate(() => ({
      scheme: getComputedStyle(document.documentElement).colorScheme,
      background: getComputedStyle(document.body).backgroundColor,
      prefersLight: matchMedia("(prefers-color-scheme: light)").matches,
    }));
    expect(look).toEqual({ scheme: "dark", background: expect.stringMatching(DARK), prefersLight: true });
    const notice = this.page.locator("footer p");
    await expect(notice).toHaveText(DISCLAIMER);
    for (const name of ["Main", "Footer"]) {
      const nav = this.page.getByRole("navigation", { name });
      await expect(nav.getByRole("link", { name: "Refunds", exact: true })).toBeVisible();
    }
    await expect(async () => {
      await notice.scrollIntoViewIfNeeded();
      // Not 1, because a phone scrolls to fractions of a pixel.
      await expect(notice).toBeInViewport({ ratio: 0.95 });
    }).toPass();
  }

  /** Nothing may reach past the right edge, unless it scrolls inside its own box. */
  async expectNoSidewaysScroll(): Promise<void> {
    const { width } = DEVICES[this.device].viewport;
    const found = await this.page.evaluate((limit) => {
      const clipped = (element: Element): boolean => {
        for (let up = element.parentElement; up && up !== document.body; up = up.parentElement) {
          if (getComputedStyle(up).overflowX !== "visible") return true;
        }
        return false;
      };
      return {
        page: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        // Hiding the overflow of the whole page would make the number above meaningless.
        hidden: [document.documentElement, document.body].some((element) => /hidden|clip/.test(getComputedStyle(element).overflowX)),
        tooWide: [...document.body.querySelectorAll("*")]
          .filter((element) => element.getBoundingClientRect().right > limit + 0.5 && !clipped(element))
          .map((element) => `${element.tagName}.${element.className}`),
      };
    }, width);
    expect(found).toEqual({ page: width, hidden: false, tooWide: [] });
  }

  // ---------------------------------------------------------------- the lobby

  /** Fills in the form and leaves the last button to the caller, since a staked table needs a wallet first. */
  async fillNewTable(mode: "Casual · Free" | "Play for $DUSK", side: "White" | "Black"): Promise<Locator> {
    await this.press(this.button("Play now"));
    const form = this.page.getByRole("form", { name: "Create table" });
    for (const label of [mode, side]) await this.press(form.getByText(label, { exact: true }));
    return form;
  }

  async openCasualTable(side: "White" | "Black"): Promise<void> {
    const form = await this.fillNewTable("Casual · Free", side);
    await this.press(form.getByRole("button", { name: "Open table" }));
    await expect(this.page.getByRole("heading", { name: "Your table is open" })).toBeVisible();
  }

  inviteLink = (): Promise<string> => this.page.getByLabel("Link to your table").inputValue();
  /** The one table in the lobby that somebody else opened. */
  joinButton = (): Locator => this.page.getByRole("tabpanel", { name: "Open tables" }).getByRole("button", { name: /^Join / });

  async connectWallet(): Promise<void> {
    const button = this.page.locator("header dusk-connect-button").getByRole("button");
    await this.press(button);
    await this.press(this.page.getByRole("dialog", { name: "Connect Dusk.Chess" }).getByRole("button", { name: /Dusk Wallet/ }));
    await expect(button).toHaveAttribute("data-status", "connected");
  }

  // ---------------------------------------------------------------- the game

  get status(): Locator {
    return this.page.locator("p.status");
  }
  square = (name: string): Locator => this.page.locator(`[data-square="${name}"]`);

  /** Two presses on the board, as soon as it is this player's turn. */
  async move(uci: string): Promise<void> {
    await expect(this.status).toHaveText("Your move");
    await this.press(this.square(uci.slice(0, 2)));
    await expect(this.square(uci.slice(0, 2))).toHaveAttribute("aria-pressed", "true");
    await this.press(this.square(uci.slice(2, 4)));
  }

  /** Picks the piece up and drops it. */
  async drag(uci: string): Promise<void> {
    await expect(this.status).toHaveText("Your move");
    await this.square(uci.slice(0, 2)).dragTo(this.square(uci.slice(2, 4)));
  }

  expectPlies = (count: number): Promise<void> => expect(this.page.locator(".moves .ply")).toHaveCount(count);
  moveList = (): Promise<string[]> => this.page.locator(".moves .ply").allInnerTexts();
  /** What stands on each square, as a screen reader hears it. */
  position = (): Promise<string[]> =>
    this.page.locator(".game-board .cell").evaluateAll((cells) => cells.map((cell) => cell.getAttribute("aria-label") ?? "").sort());

  /** A clock in milliseconds. It shows whole seconds, and tenths below ten. */
  async clock(color: Color): Promise<number> {
    const text = await this.page.getByRole("timer", { name: color === "white" ? "White clock" : "Black clock" }).innerText();
    const [minutes, seconds] = text.split(":");
    return Math.round((Number(minutes) * 60 + Number(seconds)) * 1_000);
  }
  /** "First move in 57 s" */
  async firstMoveSeconds(): Promise<number> {
    return Number(/(\d+) s/.exec(await this.page.locator(".first-move").innerText())![1]);
  }

  get matchId(): string {
    const id = /\/play\/([0-9a-f-]{36})$/.exec(new URL(this.page.url()).pathname)?.[1];
    if (!id) throw new Error(`not in a game: ${this.page.url()}`);
    return id;
  }

  /** The hash this page worked out from the record by itself, once it says that everything checks out. */
  async verifiedHash(badge: "Record matches its hash" | "Record matches the hash on chain"): Promise<string> {
    const record = this.page.getByRole("region", { name: "Game record" });
    await this.press(record.locator("summary"));
    await expect(record.locator(".badge.success")).toHaveText(badge);
    const hash = await record.locator("dt", { hasText: "Game hash" }).locator("..").locator("code").getAttribute("title");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    return hash!;
  }
}
