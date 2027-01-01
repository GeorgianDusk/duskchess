/**
 * What only a real browser can show: that nothing which floats is cut off, that nothing jumps, and that the pieces are as
 * big as their squares. Runs the built app in the end-to-end tests' Chromium at four sizes, over the fake server.
 */
import { PHASE0_CONTRACT_ID } from "@duskchess/escrow-client";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Chess } from "chess.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOOKS_KEY, THEME_PAIRINGS } from "../src/board/theme";
import { SITE_THEME_KEY, SITE_THEMES, type SiteThemeId } from "../src/lib/site-theme";
import { BLACK, CONTRACT, GOLDEN_MATCH_ID, record, SALT, STATUS, WHITE } from "../../../packages/escrow-client/test/fixtures.ts";
import { floatProblems, openBrowser, pageScroll, serveApp, SIZES, visit, type Browser, type Page, type Size, type Visit, type VisitOptions } from "./browser";
import { contrast } from "./guards";
import { CODE, FakeServer, finished, invite, live, MATCH, matchView, SCHOLARS_MATE, seek, uuid } from "./fake-server";

let browser: Browser;
let app: Awaited<ReturnType<typeof serveApp>>;
beforeAll(async () => {
  [browser, app] = await Promise.all([openBrowser(), serveApp()]);
}, 60_000);
afterAll(async () => {
  await browser?.close();
  app?.close();
});

type Setup = Omit<VisitOptions, "url" | "path" | "size">;
const fake = (): FakeServer => new FakeServer({ rendering: false });

/** Opens one page, and fails for anything the page or its console complained about, other than what a test causes itself. */
async function open(size: Size, path: string, setup: Setup, look: (visited: Visit & { page: Page }) => Promise<void>, caused?: RegExp): Promise<void> {
  const visited = await visit(browser, { url: app.url, path, size, ...setup });
  try {
    await look(visited);
    expect(visited.problems.filter((each) => !caused?.test(each)), `${path} at ${size}`).toEqual([]);
  } finally {
    await visited.close();
  }
}
const everySize = (look: (size: Size) => Promise<void>): Promise<unknown> => Promise.all((Object.keys(SIZES) as Size[]).map(look));

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** Waits for everything that moves. What is taken off the page on the way, like a shooting star, is over too. */
const settled = (page: Page): Promise<unknown> =>
  page.evaluate(() => Promise.all(document.getAnimations().map((each) => (each.effect?.getTiming().iterations === Infinity ? null : each.finished.catch(() => null)))));

/** Waits for an answer. `expect.poll` can't tell tests apart that run at the same time. */
async function becomes<T>(read: () => Promise<T>, wanted: T): Promise<void> {
  const giveUp = performance.now() + 3_000;
  while ((await read()) !== wanted && performance.now() < giveUp) await new Promise((next) => setTimeout(next, 20));
  expect(await read()).toBe(wanted);
}

/** Is open, whole and in view. */
async function expectFloat(page: Page, selector: string, where: string): Promise<void> {
  await page.locator(selector).waitFor();
  await settled(page);
  expect(await floatProblems(page, selector), where).toEqual([]);
}

/** A click on nothing in particular: the header's empty middle. */
const clickElsewhere = (page: Page): Promise<void> => page.locator("header").click({ position: { x: 3, y: 3 } });

function lobby(): FakeServer {
  const server = fake();
  server.lobby = {
    seeks: [seek(1), seek(2, { time: "10+0" }), seek(3, { kind: "STAKED", stakeLux: "1000000000" })],
    live: [live()],
    george: { state: "away" },
    publicStakedEnabled: true,
  };
  return server;
}
function lobbyWithMyTable(): FakeServer {
  const server = lobby();
  const mine = seek(5, { handle: "Guest 1000" });
  server.lobby.seeks.push(mine);
  server.session = { ...server.session, openSeek: { seekId: mine.seekId, code: mine.code } };
  return server;
}

/** Sixty moves by each side, and the same ones every time. */
function longGame(): { uci: string; san: string; elapsedMs: number }[] {
  for (let seed = 1; ; seed++) {
    const [chess, moves] = [new Chess(), [] as { uci: string; san: string; elapsedMs: number }[]];
    for (let x = seed; moves.length < 120 && !chess.isGameOver(); ) {
      x = (x * 48_271) % 2_147_483_647;
      const all = chess.moves({ verbose: true });
      const move = chess.move(all[x % all.length]!);
      moves.push({ uci: move.from + move.to + (move.promotion ?? ""), san: move.san, elapsedMs: 500 + (x % 900) });
    }
    if (moves.length === 120 && !chess.isGameOver()) return moves;
  }
}

/** A finished game of the visitor's own, won by resignation. */
function over(kind: "casual" | "staked", moves: readonly { uci: string; san: string; elapsedMs: number }[]): Setup {
  const staked = kind === "staked";
  const game = finished({
    ...(staked ? { chainId: 2, contractId: CONTRACT, matchId: GOLDEN_MATCH_ID } : {}),
    result: 1,
    termination: 2,
    plies: moves.map(({ uci, elapsedMs }) => ({ uci, elapsedMs })),
  });
  const { gameHash } = game.view.end!;
  const server = fake();
  server.records[MATCH] = game.reply;
  server.matches[MATCH] = {
    ...game.view,
    moves: [...moves],
    ply: moves.length,
    end: { result: 1, termination: 2, gameHash },
    ...(staked
      ? {
          kind: "STAKED",
          escrow: {
            contractId: CONTRACT,
            escrowMatchId: GOLDEN_MATCH_ID,
            salt: SALT,
            opponentAccount: BLACK,
            creator: "white",
            stakeLux: "1000000000",
            state: "FUNDED",
            settlementDeadline: null,
            settlement: { step: "HOLD", outcome: null, gameHash, verifySignature: null, settleSignature: null },
          },
        }
      : {}),
  };
  if (!staked) return { server };
  server.session = { ...server.session, account: WHITE };
  const match = record({ state: "Verification", verification_at: 1_010, game_hash: [...Buffer.from(gameHash, "hex")] });
  return { server, account: WHITE, chain: { chainId: 2, height: 1_010, escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: { [GOLDEN_MATCH_ID]: match } } }, requests: [] } };
}

describe.concurrent("nothing that floats is cut off, covered or off the page", () => {
  // Without a move the row with "Verified" used to stand high up, and the drawer opened under the header.
  it.each([
    ["casual", "no moves", []],
    ["casual", "four moves", SCHOLARS_MATE.slice(0, 6)],
    ["casual", "sixty moves", longGame()],
    ["staked", "no moves", []],
    ["staked", "four moves", SCHOLARS_MATE.slice(0, 6)],
    ["staked", "sixty moves", longGame()],
  ] as const)("the proof after a %s game of %s", async (kind, _, moves) => {
    await everySize((size) =>
      open(size, `/play/${MATCH}`, over(kind, moves), async ({ page }) => {
        const summary = page.locator(".verified.success summary");
        await summary.click();
        await expectFloat(page, ".verified-body", size);
        await page.keyboard.press("Escape");
        await becomes(() => page.locator(".verified[open]").count(), 0);
        await summary.click();
        await clickElsewhere(page);
        await becomes(() => page.locator(".verified[open]").count(), 0);
        // Quick clicks used to mark the word.
        await summary.dblclick();
        expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe("");
      })
    );
  });

  it.each(["/", "/practice"])("the question before a reset on %s", async (path) => {
    await everySize((size) =>
      open(size, path, { server: lobby() }, async ({ page }) => {
        await page.locator("[data-square=e2]").click();
        await page.locator("[data-square=e4]").click();
        await button(page, "Reset game").click();
        await expectFloat(page, ".reset-question", size);
        await clickElsewhere(page);
        await becomes(() => page.locator(".reset-question").count(), 0);
        await button(page, "Reset game").click();
        await button(page, "Reset").click();
        expect(await page.locator("[data-square=e2]").getAttribute("aria-label")).toBe("e2, white pawn");
      })
    );
  });

  it.each<[string, string, () => Setup]>([
    ["a casual table", "Casual", () => ({ server: lobby() })],
    ["a private table without a wallet", "Play for $DUSK", () => ({ server: lobby() })],
    ["a public table before signing in", "Open · $DUSK", () => ({ server: lobby(), account: WHITE })],
    ["another table beside one's own", "Open · $DUSK", () => ({ server: lobbyWithMyTable() })],
  ])("the form for %s", async (_, mode, setup) => {
    await everySize((size) =>
      open(size, "/", setup(), async ({ page }) => {
        await page.locator(".tables li").first().waitFor();
        await button(page, "Play now").click();
        await page.locator(".create .choice label", { hasText: mode }).click();
        await expectFloat(page, ".create-pop", size);
        await page.keyboard.press("Escape");
        await becomes(() => page.locator(".create-pop").count(), 0);
      })
    );
  });

  it.each([
    ["without a limit", uncapped, ["10", "20", "50", "100"], "4611686018.427387903", "Invite a friend · Winner takes 9,223,372,036.854775806 $DUSK · Draw refunds both."],
    ["with a limit of 2", undefined, ["1", "2"], "2.5", "Max entry is 2 $DUSK."],
  ] as const)("the form with an entry of one's own, on a contract %s", async (_, chain, picks, typed, note) => {
    await everySize((size) =>
      open(size, "/", { server: lobby(), account: WHITE, ...(chain ? { chain: chain() } : {}) }, async ({ page }) => {
        await page.locator(".tables li").first().waitFor();
        await button(page, "Play now").click();
        await page.locator(".create .choice label", { hasText: "Play for $DUSK" }).click();
        await becomes(() => page.locator(".entry label").count(), picks.length);
        expect(await page.locator(".entry label").allInnerTexts()).toEqual(picks);
        const amount = page.getByLabel("Entry in $DUSK", { exact: true });
        await page.locator(".entry label").last().click();
        expect(await amount.inputValue()).toBe("");
        expect(await amount.getAttribute("placeholder")).toBe("Custom");
        await amount.fill(typed);
        await becomes(() => page.locator(".create [aria-live]").innerText(), note);
        await expectFloat(page, ".create-pop", size);
        // Whole without scrolling, neither down nor sideways.
        const inside = await page.locator(".create-pop").evaluate((box) => [box.scrollHeight - box.clientHeight, box.scrollWidth - box.clientWidth]);
        expect(inside, size).toEqual([0, 0]);
        expect(await violations(page), size).toEqual([]);
      })
    );
  });

  it.each(["white", "black"] as const)("the pieces a pawn of %s can become, each as big as a square", async (color) => {
    const [from, to] = color === "white" ? ["7", "8"] : ["2", "1"];
    await everySize(async (size) => {
      for (const orientation of ["white", "black"]) {
        await open(size, "/practice", { server: lobby() }, async ({ page }) => {
          for (const file of ["a", "h"]) {
            const pawn = file === "a" ? "P7" : "7P";
            const startFen = color === "white" ? `8/${pawn}/8/1k6/8/8/8/4K3 w - - 0 1` : `4k3/8/8/8/1K6/8/${pawn.toLowerCase()}/8 b - - 0 1`;
            await page.evaluate((game) => sessionStorage.setItem("duskchess.practice.v1", game), JSON.stringify({ startFen, moves: [], cursor: 0, orientation, showHints: true }));
            await page.reload();
            await page.locator(`[data-square=${file}${from}]`).click();
            await page.locator(`[data-square=${file}${to}]`).click();
            const where = `${file}${to} from ${orientation}'s side, ${size}`;
            await expectFloat(page, ".promotion", where);
            const { square, pieces } = await page.evaluate(() => ({
              square: document.querySelector(".cell")!.getBoundingClientRect().width,
              pieces: [...document.querySelectorAll(".promotion .piece")].map((piece) => piece.getBoundingClientRect().width),
            }));
            expect(pieces, where).toHaveLength(4);
            for (const width of pieces) expect(Math.abs(width - square), where).toBeLessThan(1);
          }
          await clickElsewhere(page);
          await becomes(() => page.locator(".promotion").count(), 0);
        });
      }
    });
  });

  it("the wallet's dialog comes out above the form it was opened from, and Escape closes only the dialog", async () => {
    await open("laptop", "/", { server: lobby() }, async ({ page }) => {
      await button(page, "Play now").click();
      await page.locator(".create .choice label", { hasText: "Play for $DUSK" }).click();
      await page.locator(".create dusk-connect-button").getByRole("button").click();
      const dialog = page.getByRole("dialog", { name: "Connect Dusk.Chess" });
      await dialog.waitFor();
      const onTop = await page.evaluate(() => {
        const { left, top } = document.querySelector(".create-pop")!.getBoundingClientRect();
        return document.elementFromPoint(left + 40, top + 40)?.hasAttribute("data-dusk-connect-modal");
      });
      expect(onTop).toBe(true);
      await page.keyboard.press("Escape");
      await becomes(() => dialog.count(), 0);
      expect(await page.locator(".create-pop").count()).toBe(1);
    });
  });
});

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

/** What axe has to say about the page as it is now. */
async function violations(page: Page): Promise<string[]> {
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const { axe } = window as unknown as { axe: { run(node: Element): Promise<{ violations: { id: string; nodes: { html: string }[] }[] }> } };
    return (await axe.run(document.body)).violations.map((each) => `${each.id}: ${each.nodes[0]?.html}`);
  });
}

/** The most that anyone can enter, which is also the longest amount there is to show. */
const MOST = "4611686018427387903";
const uncapped = (): Setup["chain"] & object => ({
  chainId: 2,
  height: 1_010,
  escrows: { [CONTRACT]: { driver: "phase1", status: { ...STATUS, maxStakeLux: 0n, maxTotalLockedLux: 0n }, matches: {} } },
  requests: [],
});

const PAGES: [name: string, path: string, ready: string, setup: () => Setup][] = [
  ["the lobby", "/", ".tables li", () => ({ server: lobby() })],
  ["the lobby with a table of one's own", "/", ".my-table", () => ({ server: lobbyWithMyTable() })],
  ["the lobby with entries of every length", "/", ".tables .badge", () => {
    const server = lobby();
    server.lobby.seeks = ["500000000", "10000000000", "1250000000000", MOST].map((stakeLux, i) => seek(i + 1, { kind: "STAKED", stakeLux }));
    return { server, chain: uncapped() };
  }],
  ["an invite for $DUSK", `/join/${CODE}`, ".play-now", () => {
    const server = lobby();
    server.session = { ...server.session, account: WHITE };
    server.invites[CODE] = invite({ kind: "STAKED", stakeLux: MOST });
    return { server, chain: uncapped(), account: WHITE };
  }],
  ["practice", "/practice", ".cell", () => ({ server: lobby() })],
  ["the profile", "/profile", ".profile .badge", () => ({ server: lobby() })],
  ["a game", `/play/${MATCH}`, ".controls", () => {
    const server = fake();
    const moves = longGame();
    server.matches[MATCH] = matchView({ ply: 120, moves, drawOffer: "black", clocks: { white: 90_000, black: 80_000, running: "white" } });
    return { server };
  }],
  ["a finished game", `/play/${MATCH}`, ".verified.success", () => over("staked", SCHOLARS_MATE.slice(0, 6))],
  ["a watched game", `/watch/${uuid(50)}`, ".cell", () => {
    const server = lobby();
    server.watched[uuid(50)] = { matchId: uuid(50), delaySeconds: 60, fen: live().fen, lastUci: "e7e5", clocks: { white: 1_000, black: 2_000 }, end: null };
    return { server };
  }],
];

describe.concurrent.each(PAGES)("%s", (_, path, ready, setup) => {
  it("fits its window, and is readable in the colours it really has", async () => {
    await everySize((size) =>
      open(size, path, setup(), async ({ page }) => {
        await page.locator(ready).first().waitFor();
        const { x, y } = await pageScroll(page);
        expect(x, size).toBe(0);
        if (size !== "phone") expect(y, size).toBe(0);
        expect(await violations(page), size).toEqual([]);
      })
    );
  });
});

describe.concurrent("a game that only this browser could check", () => {
  /** The chain has the match but no hash for it yet, or its contract answers nothing at all. */
  const chainWith = (change: Partial<NonNullable<Setup["chain"]>>): Setup => {
    const setup = over("staked", SCHOLARS_MATE.slice(0, 6));
    return { ...setup, chain: { ...setup.chain!, ...change } };
  };
  const noHash = { [CONTRACT]: { driver: "phase1" as const, status: STATUS, matches: { [GOLDEN_MATCH_ID]: record({}) } } };

  it.each([
    ["neutral", "Its hash isn’t on chain yet", () => chainWith({ escrows: noHash }), undefined],
    ["warning", "The chain can’t be read right now", () => chainWith({ contractDown: true }), /^console: Failed to load resource: .* 500 /],
  ] as const)("says so in a %s pill and drawer that fit, are readable and move nothing", async (tone, said, setup, caused) => {
    await everySize((size) =>
      open(size, `/play/${MATCH}`, setup(), async ({ page }) => {
        const where = `${tone} at ${size}`;
        const pill = page.locator(`.verified.${tone} summary`, { hasText: "Checked locally" });
        await pill.waitFor();
        await settled(page);
        const closed = await pageScroll(page);
        // A phone scrolls down a finished game anyway, and never sideways.
        expect([closed.x, size === "phone" ? 0 : closed.y], where).toEqual([0, 0]);
        expect(await violations(page), where).toEqual([]);
        // One line, like every other button in its row.
        const { height } = (await pill.boundingBox())!;
        expect(height, where).toBeLessThan(40);

        await pill.click();
        await expectFloat(page, ".verified-body", where);
        expect(await page.locator(`.verified-body .badge.${tone}`).innerText(), where).toBe(said);
        expect(await pageScroll(page), where).toEqual(closed);
        // Nothing in the drawer is wider than the drawer.
        expect(await page.locator(".verified-body").evaluate((body) => body.scrollWidth - body.clientWidth), where).toBe(0);
        expect(await violations(page), where).toEqual([]);
      }, caused)
    );
  });
});

it("tells readers without scripts what this is, in colours they can read, and its data breaks no rule of the page's policy", async () => {
  const policy = (await fetch(app.url)).headers.get("content-security-policy")!;
  // One script may run. The data for search engines is no script, and needs no permission.
  expect(policy.match(/'sha256-[^']+'/g)).toHaveLength(1);
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: SIZES.laptop });
  try {
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("console", (message) => problems.push(message.text()));
    await page.goto(app.url);
    const title = page.getByRole("heading", { level: 1 });
    expect(await title.innerText()).toBe("Dusk.Chess: play chess free, or 1v1 for $DUSK");
    expect((await title.boundingBox())!.y).toBeLessThan(200);
    expect(await page.getByRole("link").count()).toBe(5);
    for (const name of ["robots.txt", "sitemap.xml", "llms.txt", "og-card.png"]) expect((await page.request.get(`${app.url}/${name}`)).status(), name).toBe(200);
    expect(problems.filter((each) => !/Blocked script execution|JavaScript is disabled/i.test(each))).toEqual([]);
  } finally {
    await context.close();
  }
});

it("shows every entry whole in the open tables, however long it is", async () => {
  await everySize((size) =>
    open(size, "/", PAGES.find(([name]) => name === "the lobby with entries of every length")![3](), async ({ page }) => {
      await page.locator(".tables .badge").first().waitFor();
      const outside = await page.evaluate(() =>
        [...document.querySelectorAll(".tables li")].flatMap((row) =>
          [...row.querySelectorAll(".badge, .who .muted, button")]
            .filter((part) => part.getBoundingClientRect().right > (part.closest(".who") ?? row).getBoundingClientRect().right + 0.5)
            .map((part) => part.textContent)
        )
      );
      expect(outside, size).toEqual([]);
    })
  );
});

/** What a browser remembers after someone chose this theme on the profile page. */
const themed = (id: SiteThemeId): NonNullable<VisitOptions["stored"]> => ({ [SITE_THEME_KEY]: id, [LOOKS_KEY]: JSON.stringify(THEME_PAIRINGS[id]) });
/** The type of each theme's headings, which has to come from the app's own files. */
const DISPLAY: Readonly<Record<SiteThemeId, string>> = {
  arcade: "Oxanium",
  classic: "IBM Plex Sans",
  obsidian: "IBM Plex Sans",
  hearth: "Fraunces",
  tactical: "Chakra Petch",
  cyber: "Space Grotesk",
  grandmaster: "Playfair Display",
};

/** What a theme could spoil about the boards on the page: their colours, their shape and the size of their pieces. */
const boardProblems = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".board")].flatMap((board) => {
      const cells = [...board.querySelectorAll<HTMLElement>(".cell")];
      const want = (name: string): string => {
        const probe = board.appendChild(document.createElement("i"));
        probe.style.color = `var(--square-${name})`;
        const { color } = getComputedStyle(probe);
        probe.remove();
        return color;
      };
      const [light, dark, { width, height }] = [want("light"), want("dark"), board.getBoundingClientRect()];
      const problems = cells.flatMap((cell) => {
        const [style, box, piece] = [getComputedStyle(cell), cell.getBoundingClientRect(), cell.querySelector(".piece")?.getBoundingClientRect()];
        const said = (what: string): string => `${cell.dataset.square} ${what}`;
        return [
          style.backgroundColor === (cell.classList.contains("light") ? light : dark) ? "" : said(`is ${style.backgroundColor}`),
          style.backgroundImage === "none" ? "" : said("is covered by a picture"),
          Math.abs(box.width - box.height) < 1 && Math.abs(box.width - width / 8) < 1 ? "" : said(`is ${box.width} by ${box.height}`),
          !piece || Math.abs(piece.width - box.width) < 1 ? "" : said(`has a piece ${piece.width} wide`),
          style.clipPath === "none" && style.borderRadius === "0px" && style.boxShadow === "none" ? "" : said("has a shape of its own"),
        ].filter(Boolean);
      });
      return cells.length === 64 && Math.abs(width - height) < 1 ? problems : [`a board of ${cells.length} squares, ${width} by ${height}`, ...problems];
    })
  );

/** `rgb(1, 2, 3)`, the way a browser says it, as `#010203`. */
const hexOf = (rgb: string): string => `#${(rgb.match(/\d+/g) ?? []).slice(0, 3).map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;

/** Every page that looks different in every theme, and what is on it when it is ready. */
const THEMED_PAGES = [
  ["/", ".tables .badge"],
  ["/profile", ".profile .badge"],
  [`/play/${MATCH}`, ".controls"],
  ["/practice", ".practice-moves .ply"],
] as const;

describe.concurrent.each(SITE_THEMES)("the theme $label", ({ id }) => {
  it.each(["laptop", "desktop", "phone"] as const)("fits every page, is readable and leaves the boards alone on a %s", async (size) => {
    const server = lobby();
    // As long as a name can be.
    server.session = { ...server.session, handle: "Magnus the Dwarfsen5", avatar: "dwarf" };
    server.matches[MATCH] = matchView({ ply: 120, moves: longGame(), drawOffer: "black", clocks: { white: 90_000, black: 80_000, running: "white" } });
    await open(size, "/licences", { server, account: WHITE, stored: themed(id) }, async ({ page }) => {
      const practice = { startFen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", moves: ["e2e4", "d7d5", "e4d5"], cursor: 3, orientation: "white", showHints: true };
      await page.evaluate((game) => sessionStorage.setItem("duskchess.practice.v1", game), JSON.stringify(practice));
      for (const [path, ready] of THEMED_PAGES) {
        const where = `${path} at ${size}`;
        await page.goto(app.url + path);
        await page.locator(ready).first().waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await settled(page);
        const { x, y } = await pageScroll(page);
        expect([x, size === "phone" ? 0 : y], where).toEqual([0, 0]);
        expect(await violations(page), where).toEqual([]);
        expect(await boardProblems(page), where).toEqual([]);
        const look = await page.evaluate(() => {
          const heading = [...document.querySelectorAll<HTMLElement>("h1, h2, .brand")].find((each) => each.offsetWidth > 1)!;
          const linesOf = (element: Element): number => {
            const text = document.createRange();
            text.selectNodeContents(element);
            return new Set([...text.getClientRects()].map(({ top }) => Math.round(top))).size;
          };
          return {
            theme: document.documentElement.dataset.theme,
            type: getComputedStyle(heading).fontFamily.split(",")[0]!.replaceAll('"', ""),
            loaded: [...document.fonts].filter(({ status }) => status === "loaded").map(({ family }) => family.replaceAll('"', "")),
            failed: [...document.fonts].filter(({ status }) => status === "error").map(({ family }) => family),
            header: Math.round(document.querySelector("header")!.getBoundingClientRect().height),
            mark: [...document.querySelectorAll<SVGElement>(".brand .mark, .brand .mark path")].map((part) => (part.matches("path") ? getComputedStyle(part).fill : `${part.getBoundingClientRect().width}`)),
            ground: getComputedStyle(document.body).backgroundColor,
            footer: linesOf(document.querySelector("footer p")!),
          };
        });
        expect([look.theme, look.type, look.failed], where).toEqual([id, DISPLAY[id], []]);
        expect(look.loaded, where).toContain(DISPLAY[id]);
        // One row on a desktop and two on a phone, whatever the type and however long the name.
        expect(look.header, where).toBeLessThan(size === "phone" ? 112 : 54);
        if (size !== "phone") expect(look.footer, where).toBe(1);
        // The ring and the rook can be told from each other, and both from what is behind them.
        const [width, ring = "", rook = ""] = look.mark;
        expect(width, where).toBe(size === "phone" ? "24" : "32");
        expect(ring, where).not.toBe(rook);
        for (const part of [ring, rook]) expect(contrast(hexOf(part), hexOf(look.ground)), where).toBeGreaterThan(4.5);
      }
      // 20 px, so no column of a Pixel ’96 piece is lost.
      expect(await page.locator(".captured-pieces img").first().evaluate((piece) => piece.getBoundingClientRect().width)).toBe(20);
    });
  });
});

describe.concurrent("choosing a theme", () => {
  it("would be caught spoiling a board, as the look of its buttons once did", async () => {
    await open("laptop", "/practice", { server: lobby() }, async ({ page }) => {
      await page.locator(".cell").first().waitFor();
      expect(await boardProblems(page)).toEqual([]);
      await page.addStyleTag({ content: "button.cell { background: var(--button); border-radius: 3px }" });
      const problems = (await boardProblems(page)).join("\n");
      for (const what of ["e4 is covered by a picture", "e4 has a shape of its own"]) expect(problems).toContain(what);
    });
  });

  it("is there from the first picture on, before any file of the app has run", async () => {
    await Promise.all(
      SITE_THEMES.map(async ({ id }) => {
        const visited = await visit(browser, { url: app.url, path: "/licences", size: "laptop", server: lobby(), stored: themed(id) });
        try {
          const { page } = visited;
          await page.locator("header").waitFor();
          const colour = (): Promise<string> => page.evaluate(() => `${document.documentElement.dataset.theme} ${getComputedStyle(document.body).backgroundColor}`);
          const wanted = await colour();
          expect(wanted.split(" ")[0]).toBe(id);
          await page.route(/\/assets\/.*\.js$/, (route) => route.abort());
          await page.reload();
          expect(await page.locator("#root").innerHTML()).toBe("");
          expect(await colour()).toBe(wanted);
        } finally {
          await visited.close();
        }
      })
    );
  });

  it("changes the whole page in one click, moves nothing, and reaches a second tab", async () => {
    await open("laptop", "/profile", { server: lobby() }, async ({ page, context }) => {
      await page.locator(".profile .badge").waitFor();
      const other = await context.newPage();
      await other.goto(`${app.url}/practice`);
      await other.locator(".cell").first().waitFor();
      const seen = new Set<string>();
      for (const { id, label } of [...SITE_THEMES.slice(1), SITE_THEMES[0]!]) {
        await page.getByRole("radio", { name: label, exact: true }).and(page.locator(".themes input")).click();
        const { board, pieces } = THEME_PAIRINGS[id];
        for (const [tab, shown] of [[page, ".looks .mini-board"], [other, ".board-frame"]] as const) {
          await becomes(() => tab.evaluate((where) => `${document.documentElement.dataset.theme} ${document.querySelector<HTMLElement>(where)!.dataset.board}`, shown), `${id} ${board}`);
          await becomes(() => tab.locator(`${shown} .piece`).first().evaluate((piece) => (piece as HTMLImageElement).src.split("/").at(-2)!), pieces);
        }
        expect(await page.locator('meta[name="theme-color"]').getAttribute("content")).toBe(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()));
        seen.add(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
        const { x, y } = await pageScroll(page);
        expect([x, y], id).toEqual([0, 0]);
      }
      expect(seen.size).toBe(SITE_THEMES.length);
    });
  });
});

/** Both escrows, because the recovery page reads the old one too. */
const bothEscrows = (): NonNullable<Setup["chain"]> => ({
  chainId: 2,
  height: 1_010,
  escrows: {
    [CONTRACT]: { driver: "phase1", status: STATUS, matches: {} },
    [PHASE0_CONTRACT_ID]: { driver: "phase0", status: { ...STATUS, contractId: PHASE0_CONTRACT_ID }, matches: {} },
  },
  requests: [],
});

describe.concurrent("the refunds page", () => {
  const ended = record({ state: "Expired", resolution: "Expired" });
  const withMatches = (): NonNullable<Setup["chain"]> => {
    const chain = bothEscrows();
    chain.escrows[CONTRACT]!.matches = { [GOLDEN_MATCH_ID]: ended, [SALT]: record({ state: "Verification" }) };
    chain.height = 1_070;
    return chain;
  };
  const hidden = ["Dusk node", "Match ID"];
  /** How far the column is from the middle of the page. */
  const offCentre = (page: Page): Promise<number> =>
    page.locator(".recover").evaluate((column) => {
      const { left, right } = column.getBoundingClientRect();
      return Math.abs((left + right) / 2 - document.documentElement.clientWidth / 2);
    });

  it("shows a stranger one thing to do, whole and without scrolling on a desktop", async () => {
    await everySize((size) =>
      open(size, "/recover", { server: lobby(), chain: bothEscrows() }, async ({ page }) => {
        const connect = page.locator(".recover dusk-connect-button").getByRole("button");
        await connect.waitFor();
        expect(await page.locator("h1").innerText()).toBe("Get your $DUSK back");
        expect(await page.locator("details.advanced").getAttribute("open")).toBeNull();
        for (const label of hidden) expect(await page.getByLabel(label).isVisible(), label).toBe(false);
        expect(await offCentre(page), size).toBeLessThan(1);
        const { x, y } = await pageScroll(page);
        expect([x, size === "phone" ? 0 : y], size).toEqual([0, 0]);
        expect(await violations(page), size).toEqual([]);
        await connect.click();
        await page.getByRole("dialog", { name: "Connect Dusk.Chess" }).waitFor();
      })
    );
  });

  it("lists what there is to claim, and opens Advanced and the commands only when asked", async () => {
    await everySize((size) =>
      open(size, "/recover", { server: lobby(), chain: withMatches(), account: WHITE }, async ({ page }) => {
        await page.locator(".recover-card").nth(1).waitFor();
        expect(await page.locator(".recover dusk-connect-button").count()).toBe(0);
        expect(await page.locator("main").innerText()).not.toMatch(/stake|escrow|contract|\bnode\b|server|rusk-wallet/i);
        expect(await offCentre(page), size).toBeLessThan(1);
        expect((await pageScroll(page)).x, size).toBe(0);
        expect(await violations(page), size).toEqual([]);

        await page.locator(".advanced > summary").click();
        for (const label of hidden) expect(await page.getByLabel(label).isVisible(), label).toBe(true);
        await page.locator(".contracts dd.num").nth(1).waitFor();
        await page.getByText("Use the command line instead").first().click();
        expect(await page.locator(".command pre").first().isVisible()).toBe(true);
        // A command is long, and none of it may push the page sideways.
        expect((await pageScroll(page)).x, size).toBe(0);
        expect(await offCentre(page), size).toBeLessThan(1);
        expect(await violations(page), size).toEqual([]);

        await page.getByLabel("Match ID").fill(GOLDEN_MATCH_ID);
        await button(page, "Look up").click();
        await page.locator(".advanced .recover-card").waitFor();
        expect(await page.locator("details.advanced").getAttribute("open")).toBe("");
      })
    );
  });
});

describe.concurrent("nothing jumps or flickers", () => {
  it("goes from page to page without ever standing empty, though each is a file of its own", async () => {
    const server = lobby();
    server.watched[uuid(50)] = { matchId: uuid(50), delaySeconds: 60, fen: live().fen, lastUci: "e7e5", clocks: { white: 1_000, black: 2_000 }, end: null };
    await open("laptop", "/", { server, chain: bothEscrows() }, async ({ page }) => {
      await page.locator(".tables li").first().waitFor();
      // By now the others were fetched in the background.
      await page.waitForLoadState("networkidle");
      const files = await page.evaluate(() => performance.getEntriesByType("resource").map(({ name }) => /\/assets\/([A-Z]\w+)-[^/]+\.js$/.exec(name)?.[1]).filter(Boolean));
      expect(files.sort()).toEqual(expect.arrayContaining(["Licences", "Practice", "Profile", "Recover", "Watch"]));
      await page.evaluate(() => {
        const main = document.querySelector("main")!;
        const seen = ((window as unknown as { empty: string[] }).empty = [] as string[]);
        // Every frame that could be painted, and not only the ones a test happens to look at.
        const look = (): void => {
          if (!main.querySelector("h1")) seen.push(location.pathname);
          requestAnimationFrame(look);
        };
        look();
      });
      for (const [link, heading] of [
        ["nav a[href=practice]", "Practice"],
        ["nav a[href=recover]", "Get your $DUSK back"],
        [".profile-pill", "Profile"],
        ["footer a[href=licences]", "Licences"],
        ["header .brand", "Play Chess for $DUSK"],
        [".live-games .button", "Watching a game"],
      ] as const) {
        if (link.startsWith(".live")) await page.getByRole("tab", { name: /Live games/ }).click();
        await page.locator(link).first().click();
        await page.getByRole("heading", { level: 1, name: heading }).waitFor({ state: "attached" });
      }
      expect(await page.evaluate(() => (window as unknown as { empty: string[] }).empty)).toEqual([]);
    });
  });

  it("draws nothing before the page that was asked for is there", async () => {
    await Promise.all(
      [["/practice", "Practice"], ["/profile", "Profile"], ["/recover", "Get your $DUSK back"], ["/licences", "Licences"]].map(async ([path, heading]) => {
        const visited = await visit(browser, { url: app.url, path: "/nowhere", size: "laptop", server: lobby(), chain: bothEscrows() });
        try {
          const { page } = visited;
          await page.addInitScript(() => {
            const count = window as unknown as { empty: number };
            count.empty = 0;
            const look = (): void => {
              if (document.querySelector("header") && !document.querySelector("main h1")) count.empty++;
              requestAnimationFrame(look);
            };
            look();
          });
          await page.goto(app.url + path);
          await page.getByRole("heading", { level: 1, name: heading! }).waitFor();
          expect(await page.evaluate(() => (window as unknown as { empty: number }).empty), path).toBe(0);
          expect(visited.problems).toEqual([]);
        } finally {
          await visited.close();
        }
      })
    );
  });

  it("rolls the dice for a name without moving anything else, and without turning them for whoever wants no motion", async () => {
    await everySize((size) =>
      open(size, "/profile", { server: lobby() }, async ({ page }) => {
        await page.locator(".profile .badge").waitFor();
        const dice = button(page, "Random chess name");
        const animation = (): Promise<string> => page.locator(".dice").evaluate((element) => getComputedStyle(element).animationName);
        const top = async (): Promise<number> => (await page.locator(".avatars").boundingBox())!.y;
        const before = await top();
        expect(await animation()).toBe("none");
        await dice.click();
        expect(await animation()).toBe("roll");
        await settled(page);
        expect(await top(), size).toBeCloseTo(before, 0);
        const { x, y } = await pageScroll(page);
        expect([x, size === "phone" ? 0 : y], size).toEqual([0, 0]);
        expect(await violations(page), size).toEqual([]);
        await page.emulateMedia({ reducedMotion: "reduce" });
        await dice.click();
        expect(await animation()).toBe("none");
      })
    );
  });

  it("keeps the buttons of a game where they are from before the first move on", async () => {
    await Promise.all(
      (["laptop", "phone"] as const).map(async (size) => {
        const server = fake();
        server.matches[MATCH] = matchView();
        await open(size, `/play/${MATCH}`, { server }, async ({ page }) => {
          await button(page, "Resign").waitFor();
          const top = (): Promise<number> => page.evaluate(() => document.querySelector(".controls .row")!.getBoundingClientRect().top + scrollY);
          const before = await top();
          for (const [i, move] of SCHOLARS_MATE.slice(0, 4).entries()) {
            await server.push("match.move", { matchId: MATCH, ply: i + 1, ...move, clocks: { white: 99_000, black: 99_000, running: i % 2 ? "white" : null } });
          }
          await becomes(() => page.locator(".moves .ply").count(), 4);
          expect(await top(), size).toBeCloseTo(before, 0);
        });
      })
    );
  });

  it("keeps a button as wide as it was while it says Copied", async () => {
    await open("laptop", "/", { server: lobbyWithMyTable() }, async ({ page }) => {
      const copy = page.locator(".share button");
      const width = async (): Promise<number> => (await copy.boundingBox())!.width;
      const before = await width();
      await copy.click();
      await becomes(() => copy.innerText(), "Copied");
      expect(await width()).toBeCloseTo(before, 1);
    });
  });

  it("shows the last move of a long game, also when something takes room from the list", async () => {
    const server = fake();
    const view = (change = {}) => matchView({ ply: 120, moves: longGame(), clocks: { white: 90_000, black: 80_000, running: "white" }, ...change });
    server.matches[MATCH] = view();
    await open("laptop", `/play/${MATCH}`, { server }, async ({ page }) => {
      const list = page.locator("ol.moves");
      const hidden = (): Promise<number> => list.evaluate((box) => Math.round(box.scrollHeight - box.scrollTop - box.clientHeight));
      await list.waitFor();
      expect(await hidden()).toBe(0);
      await server.push("match.state", view({ opponentOnline: false, drawOffer: "black" }));
      await page.locator(".offer").waitFor();
      await becomes(hidden, 0);
    });
  });

  it("has every piece at hand before it is needed, for the board and for the profile's preview", async () => {
    await open("laptop", "/profile", { server: lobby() }, async ({ page }) => {
      await page.waitForLoadState("networkidle");
      // From here on nothing can be fetched any more.
      await page.context().setOffline(true);
      for (const set of ["cburnett", "chessnut", "neon", "spatial", "fantasy", "pixel"]) {
        const missing = await page.evaluate((name) => {
          document.querySelector<HTMLInputElement>(`.sets input[value=${name}]`)!.click();
          return new Promise<string[]>((done) =>
            requestAnimationFrame(() => {
              const pieces = [...document.querySelectorAll<HTMLImageElement>(".looks-board .piece")];
              done(pieces.filter((piece) => !piece.src.includes(`/${name}/`) || !piece.complete || piece.naturalWidth === 0).map((piece) => piece.src));
            })
          );
        }, set);
        expect(missing).toEqual([]);
      }
    });
  });
});

describe.concurrent("the small delights", () => {
  const setup = (id: SiteThemeId): Setup => ({ server: lobby(), stored: themed(id) });
  /** What would be hit there, whatever lies over it. */
  const hit = (page: Page, selector: string): Promise<boolean> =>
    page.locator(selector).evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    });
  const clickBrand = async (page: Page): Promise<void> => {
    for (let i = 0; i < 5; i++) await page.locator(".top .brand").click();
    await page.locator(".toast").waitFor();
  };

  it.each(SITE_THEMES)("celebrate over the page in $label, and leave it as wide, as high, as readable and as clickable as it was", async ({ id }) => {
    await Promise.all(
      (["laptop", "phone"] as const).map((size) =>
        open(size, "/", setup(id), async ({ page }) => {
          await page.locator(".tables li").first().waitFor();
          const before = await pageScroll(page);
          await clickBrand(page);
          expect(await page.locator(".burst").count(), size).toBe(id === "hearth" ? 5 : 1);
          expect(await pageScroll(page), size).toEqual(before);
          expect([before.x, size === "phone" ? 0 : before.y], size).toEqual([0, 0]);
          expect(await page.evaluate(() => [...document.querySelectorAll(".delight, .delight *, .embers, .embers *")].filter((each) => getComputedStyle(each).pointerEvents !== "none").length)).toBe(0);
          expect(await hit(page, ".play-now"), size).toBe(true);
          expect(await violations(page), size).toEqual([]);
        })
      )
    );
  });

  it.each(SITE_THEMES)("stand still in $label for whoever wants no motion", async ({ id }) => {
    await open("laptop", "/", setup(id), async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.reload();
      await page.locator(".tables li").first().waitFor();
      await clickBrand(page);
      for (const selector of [".tables li:nth-child(2)", ".tables .primary >> nth=1", "[data-square=e2]", ".play-now"]) {
        await page.locator(selector).hover();
        expect(await page.evaluate(() => document.getAnimations().flatMap((each) => (each instanceof CSSAnimation ? [each.animationName] : []))), selector).toEqual([]);
      }
      await page.locator("[data-square=e2]").hover();
      expect(await page.evaluate(() => getComputedStyle(document.querySelector("[data-square=e2] .piece")!).transform)).toBe("none");
      expect(await page.locator(".burst, .shooting-star, .shimmer").count()).toBe(0);
      expect(await page.locator(".embers").isVisible()).toBe(false);
    });
  });

  it("put the moon under the pointer at every size, and never over the button beside it", async () => {
    await everySize((size) =>
      open(size, "/", setup("arcade"), async ({ page }) => {
        await page.locator(".tables li").first().waitFor();
        expect([await hit(page, ".moon"), await hit(page, ".play-now")], size).toEqual([true, true]);
        const { x, y, width, height } = (await page.locator(".moon").boundingBox())!;
        await page.mouse.click(x + width / 2, y + height / 2);
        expect(await page.locator(".moon").getAttribute("data-tint"), size).toBe("1");
        expect(await page.locator(".hero-art .shooting-star").count(), size).toBe(1);
        expect((await pageScroll(page)).x, size).toBe(0);
        await button(page, "Play now").click();
        await expectFloat(page, ".create-pop", size);
      })
    );
  });

  it("lift only a piece that may move, which can still be dragged and clicked", async () => {
    await open("laptop", "/practice", { server: lobby() }, async ({ page }) => {
      const lift = async (square: string): Promise<string> => {
        await page.locator(`[data-square=${square}]`).hover();
        await settled(page);
        return page.locator(`[data-square=${square}] .piece`).evaluate((piece) => getComputedStyle(piece).transform);
      };
      expect(await lift("e2")).toBe("matrix(1.03, 0, 0, 1.03, 0, -2)");
      expect(await lift("e7")).toBe("none");
      await page.locator("[data-square=e2]").dragTo(page.locator("[data-square=e4]"));
      expect(await lift("e7")).toBe("matrix(1.03, 0, 0, 1.03, 0, -2)");
      await page.locator("[data-square=e7]").click();
      await page.locator("[data-square=e5]").click();
      await becomes(() => page.locator(".practice-moves .ply").count(), 2);
    });
  });
});

describe.concurrent("the board under a pointer", () => {
  it("keeps the colour of a square that is pointed at, so its piece and its mark stay visible", async () => {
    await open("laptop", "/practice", { server: lobby() }, async ({ page }) => {
      const pointAt = async (selector: string): Promise<[string, string]> => {
        const colour = (): Promise<string> => page.locator(selector).evaluate((element) => getComputedStyle(element).backgroundColor);
        const before = await colour();
        await page.locator(selector).hover();
        // A colour that fades in has only begun to change by now.
        await page.waitForTimeout(200);
        return [await colour(), before];
      };
      await page.locator("[data-square=e2]").click();
      for (const square of ["e4", "e7"]) {
        const [now, before] = await pointAt(`[data-square=${square}]`);
        expect(now, square).toBe(before);
      }
      // The same for a black piece in the choice for a pawn.
      const startFen = "4k3/8/8/8/1K6/8/3p4/8 b - - 0 1";
      await page.evaluate((game) => sessionStorage.setItem("duskchess.practice.v1", game), JSON.stringify({ startFen, moves: [], cursor: 0, orientation: "white", showHints: true }));
      await page.reload();
      await page.locator("[data-square=d2]").click();
      await page.locator("[data-square=d1]").click();
      const [now, before] = await pointAt(".promotion button:last-child");
      expect(now).toBe(before);
    });
  });

  it("lets a finger drag one's own pieces, and scroll the page from any other square", async () => {
    await open("phone", "/practice", { server: lobby() }, async ({ page }) => {
      await page.locator(".cell").first().waitFor();
      const held = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".cell")].filter((cell) => getComputedStyle(cell).touchAction === "none").map((cell) => cell.dataset.square!));
      expect(held.sort()).toEqual([..."abcdefgh"].flatMap((file) => [`${file}1`, `${file}2`]));
      expect(await page.evaluate(() => getComputedStyle(document.querySelector(".board")!).touchAction)).toBe("auto");
    });
  });

  it("drags a pawn to the last row, and leaves the choice of the piece open", async () => {
    await open("laptop", "/practice", { server: lobby() }, async ({ page }) => {
      const startFen = "8/3P4/8/1k6/8/8/8/4K3 w - - 0 1";
      await page.evaluate((game) => sessionStorage.setItem("duskchess.practice.v1", game), JSON.stringify({ startFen, moves: [], cursor: 0, orientation: "white", showHints: true }));
      await page.reload();
      await page.locator("[data-square=d7]").dragTo(page.locator("[data-square=d8]"));
      await button(page, "knight").click();
      expect(await page.locator("[data-square=d8]").getAttribute("aria-label")).toBe("d8, white knight");
    });
  });
});
