/** Rules that must fail the build when someone breaks them. Each one is also shown a planted violation. */
import { DEFAULT_NODE_URL, PHASE0_DRIVER_SHA256, PHASE1_DRIVER_SHA256 } from "@duskchess/escrow-client";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { build, type Rolldown } from "vite";
import { beforeAll, describe, expect, it } from "vitest";
import { resolvePackages } from "../scripts/dependencies";
import { notices, NOTICES } from "../scripts/licences";
import { BOARDS, PIECE_SETS, THEME_PAIRINGS, type BoardId } from "../src/board/theme";
import { RING, ROOK } from "../src/components/RookMoon";
import { PAGE_META, robotsOf, SITE } from "../src/lib/page-meta";
import { DEFAULT_SITE_THEME, SITE_THEME_KEY, SITE_THEMES } from "../src/lib/site-theme";
import { LICENSED, PIECES } from "../src/views/Licences";
import { contrast, filesIn, importsFrom, judgeLicence, licenceProblems, lightProblems, recoveryProblems, REPO, slash, strayColours, svgProblems, tokensOf, WEB, type Graph } from "./guards";

const read = (path: string): string => readFileSync(resolve(WEB, path), "utf8");
const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const SOURCES = filesIn(resolve(WEB, "src"), /\.(?:tsx?|css)$/);
const PAGES = ["index.html", "recover.html"];
const FOOTER = "Dusk.Chess is an independent app built on Dusk. Not an official Dusk product. Testnet only (dusk:2): test-DUSK has no value.";

describe("1. the recovery page needs nobody's server", () => {
  const graph = importsFrom("src/recover-main.tsx");
  const names = [...graph.files.keys()].map((path) => slash(relative(REPO, path)));

  it("reaches the recovery code and the escrow client, and nothing forbidden", () => {
    expect(names).toEqual(
      expect.arrayContaining(["apps/web/src/views/Recover.tsx", "packages/escrow-client/src/recovery.ts", "packages/escrow-client/src/pages.ts"])
    );
    expect(recoveryProblems(graph, [DEFAULT_NODE_URL])).toEqual([]);
  });

  it("covers every file of the escrow client, used by the page or not", () => {
    const all = new Map(filesIn(resolve(REPO, "packages/escrow-client/src"), /\.ts$/).map((path) => [path, readFileSync(path, "utf8")]));
    expect(all.size).toBeGreaterThan(8);
    expect(recoveryProblems({ files: all, packages: new Set() }, [DEFAULT_NODE_URL])).toEqual([]);
    const manifest = JSON.parse(readFileSync(resolve(REPO, "packages/escrow-client/package.json"), "utf8")) as { dependencies: object };
    expect(Object.keys(manifest.dependencies)).toEqual(["@dusk-network/connect", "@dusk-network/dusk-node"]);
  });

  it.each<[string, Partial<{ file: string; source: string; pack: string }>, RegExp]>([
    ["a protocol import", { pack: "@duskchess/protocol" }, /imports @duskchess\/protocol/],
    ["a socket library", { pack: "ws" }, /imports ws/],
    ["the server folder", { file: "apps/web/src/server/api.ts", source: "" }, /reaches .*server\/api/],
    ["a backend service", { file: "services/game-server/src/hub.ts", source: "" }, /reaches services/],
    ["a WebSocket", { source: "new WebSocket(url)" }, /uses WebSocket/],
    ["a request of its own", { source: 'await fetch("x")' }, /uses fetch\(/],
    ["a server route", { source: 'const path = "/api/session"' }, /uses/],
    ["another host", { source: 'const a = "https://duskchess.example"' }, /names https:\/\/duskchess\.example/],
    ["another build variable", { source: "import.meta.env.VITE_SERVER_URL" }, /reads VITE_SERVER_URL/],
  ])("notices %s", (_, { file = "apps/web/src/views/X.tsx", source = "", pack }, why) => {
    const planted: Graph = { files: new Map([[resolve(REPO, file), source]]), packages: new Set(pack ? [pack] : []) };
    expect(recoveryProblems(planted, [DEFAULT_NODE_URL]).join("\n")).toMatch(why);
  });
});

describe("the built pages", () => {
  let output: (Rolldown.OutputChunk | Rolldown.OutputAsset)[];
  beforeAll(async () => {
    const built = (await build({ root: WEB, configFile: resolve(WEB, "vite.config.ts"), logLevel: "silent", build: { write: false } })) as Rolldown.RolldownOutput;
    output = built.output;
  }, 60_000);
  const chunk = (name: string): Rolldown.OutputChunk => {
    const found = output.find((o): o is Rolldown.OutputChunk => o.type === "chunk" && o.fileName === name);
    if (!found) throw new Error(`no chunk ${name}`);
    return found;
  };
  /** Every module that opening one page loads. */
  const modulesOf = (entry: string): string[] => {
    const seen = new Set<string>();
    const visit = (name: string): void => {
      if (seen.has(name)) return;
      seen.add(name);
      const { imports, dynamicImports } = chunk(name);
      [...imports, ...dynamicImports].forEach(visit);
    };
    visit(output.find((o): o is Rolldown.OutputChunk => o.type === "chunk" && o.isEntry && o.name === entry)!.fileName);
    return [...seen].flatMap((name) => chunk(name).moduleIds.map(slash));
  };
  const SERVER = /\/apps\/web\/src\/(?:server|game|staked|board)\/|\/packages\/(?:protocol|game-record)\/|\/node_modules\/(?:zod|chess\.js)\//;

  it("load no server code for recovery, not even in a shared file", () => {
    expect(modulesOf("recover").filter((id) => SERVER.test(id))).toEqual([]);
    // The same search finds all of it in the main app, so it isn't blind.
    expect(modulesOf("index").filter((id) => SERVER.test(id)).length).toBeGreaterThan(20);
  });

  it("open the lobby and a game without the code of the other pages, which come in files of their own", () => {
    const entry = output.find((o): o is Rolldown.OutputChunk => o.type === "chunk" && o.isEntry && o.name === "index")!;
    const atOnce = new Set<string>();
    const visit = (name: string): void => {
      if (atOnce.has(name)) return;
      atOnce.add(name);
      chunk(name).imports.forEach(visit);
    };
    visit(entry.fileName);
    const viewsIn = (names: readonly string[]): string[] =>
      names.flatMap((name) => chunk(name).moduleIds.map(slash)).flatMap((id) => /\/src\/views\/(\w+)\.tsx$/.exec(id)?.[1] ?? []).sort();
    expect(viewsIn([...atOnce])).toEqual(["Join", "Lobby", "Play", "pages"].sort());
    const later = output.flatMap((o) => (o.type === "chunk" && !atOnce.has(o.fileName) ? [o.fileName] : []));
    expect(viewsIn(later)).toEqual(["Licences", "Practice", "Profile", "Recover", "Watch"]);
    expect(entry.dynamicImports.length).toBe(5);
  });

  it("use only relative addresses, so they work in any folder", () => {
    for (const page of PAGES) {
      const html = String((output.find((o) => o.fileName === page) as Rolldown.OutputAsset).source);
      const addresses = loadedBy(html);
      expect(addresses.length, page).toBeGreaterThanOrEqual(3);
      expect(addresses.filter((address) => !address.startsWith("./")), page).toEqual([]);
      expect(addresses.filter((address) => address.includes("icon")), page).toEqual(["./icon.svg"]);
      expect(read(page), page).toContain('<link rel="icon" href="./icon.svg" type="image/svg+xml" />');
    }
  });

  it("would notice a file from a fixed address, and lets only this site's own name and the links for readers without scripts be one", () => {
    const named = `<link rel="canonical" href="${SITE}" /><noscript><a href="https://x.example">x</a></noscript>`;
    expect(loadedBy(named)).toEqual([]);
    for (const planted of ['<script src="/a.js"></script>', `<link rel="stylesheet" href="${SITE}a.css">`, '<link rel="icon" href="/icon.svg">', '<link rel="canonical" href="https://x.example/" />', '<a href="/practice">x</a>']) {
      expect(loadedBy(named + planted).filter((address) => !address.startsWith("./")), planted).toHaveLength(1);
    }
  });
});

/** Every address in a page that has to work in any folder: all but its published name, and links that only show without scripts. */
function loadedBy(html: string): string[] {
  const rest = html.replace(`<link rel="canonical" href="${SITE}" />`, "").replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
  return [...rest.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
}

describe("what search engines, answer engines and link previews read", () => {
  const html = read("index.html");
  const meta = (page: string, name: string): string | undefined => new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)" />`).exec(page)?.[1];
  const shipped = (name: string): string => read(`public/${name}`);
  type Node = Record<string, unknown> & { "@type": string | string[] };
  const graph = (JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1]!) as { "@graph": Node[] })["@graph"];

  it("says the same as the app does once it runs, in every place that is read without it", () => {
    const { title, description } = PAGE_META.home;
    expect(html).toContain(`<title>${title}</title>`);
    for (const name of ["og:title", "twitter:title"]) expect(meta(html, name), name).toBe(title);
    for (const name of ["description", "og:description", "twitter:description"]) expect(meta(html, name), name).toBe(description);
    expect(meta(html, "robots")).toBe(robotsOf("home"));
    expect(html).toContain(`<link rel="canonical" href="${SITE}" />`);
    expect(meta(html, "og:url")).toBe(SITE);
    const recover = read("recover.html");
    expect([meta(recover, "og:title"), meta(recover, "description"), meta(recover, "og:description")]).toEqual([PAGE_META.recover.title, PAGE_META.recover.description, PAGE_META.recover.description]);
    expect(meta(recover, "robots")).toBe("noindex");
    // Discord draws its bar in this one. The app puts the theme's own colour there as soon as it runs.
    for (const page of PAGES) expect(meta(read(page), "theme-color"), page).toBe("#43F5A1");
  });

  it("names a card that is there, as large as it says and small enough for every preview", () => {
    for (const name of ["og:image", "twitter:image"]) expect(meta(html, name), name).toBe(`${SITE}og-card.png`);
    expect(meta(html, "twitter:card")).toBe("summary_large_image");
    const card = readFileSync(resolve(WEB, "public/og-card.png"));
    expect(card.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect([card.readUInt32BE(16), card.readUInt32BE(20)].map(String)).toEqual([meta(html, "og:image:width"), meta(html, "og:image:height")]);
    expect(card.length).toBeLessThan(150_000);
  });

  it("has the mark of the header in the browser's tab, on a dark plate of its own, in a drawing that is only a drawing", () => {
    const icon = shipped("icon.svg");
    expect(svgProblems(icon)).toEqual([]);
    expect([...icon.matchAll(/ d="([^"]+)"/g)].map((m) => m[1])).toEqual([RING, ROOK]);
    const [plate = "", ring = "", rook = ""] = [...icon.matchAll(/fill="(#[0-9A-F]{6})"/g)].map((m) => m[1]!);
    expect(icon).toMatch(/<rect width="64" height="64" rx="\d+" fill="#0A0D1A"\/>/);
    // So neither of them gets lost, whatever colour the tab has.
    for (const part of [ring, rook]) expect(contrast(part, plate), part).toBeGreaterThan(7);
  });

  it("describes the site, the app and five questions as data", () => {
    expect(graph.map((node) => node["@type"])).toEqual(["WebSite", ["WebApplication", "VideoGame"], "FAQPage"]);
    for (const node of graph.slice(0, 2)) expect(node).toMatchObject({ name: "Dusk.Chess", url: SITE, description: PAGE_META.home.description });
    const questions = graph[2]!.mainEntity as { name: string; acceptedAnswer: { text: string } }[];
    expect(questions).toHaveLength(5);
    for (const { name, acceptedAnswer } of questions) expect([name.endsWith("?"), acceptedAnswer.text.length > 80], name).toEqual([true, true]);
  });

  it("lets everyone read the public pages, and nobody the games, the invites and the API", () => {
    const robots = shipped("robots.txt");
    const groups = robots.split(/\n\n/).filter((group) => /^User-agent/m.test(group));
    const closed = ["/api/", "/ws", "/play/", "/watch/", "/join/", "/recover", "/recover.html"];
    const PREVIEWS = ["Discordbot", "Twitterbot", "TelegramBot", "Slackbot"];
    const named = (group: string): string[] => [...group.matchAll(/^User-agent: (.+)$/gm)].map((m) => m[1]!);
    expect(groups.map(named)).toEqual([expect.arrayContaining(["Googlebot", "Bingbot", "OAI-SearchBot", "ClaudeBot"]), PREVIEWS, ["*"]]);
    // A crawler reads only the group with its own name, so every group needs all of the rules.
    for (const group of groups) {
      // An invite is sent to be seen, so what draws the card of a shared link may fetch it. Its page still says noindex.
      const previews = named(group).join() === PREVIEWS.join();
      expect([...group.matchAll(/^Disallow: (.+)$/gm)].map((m) => m[1])).toEqual(previews ? closed.filter((path) => path !== "/join/") : closed);
      expect([...group.matchAll(/^Allow: (.+)$/gm)].map((m) => m[1])).toEqual(previews ? ["/", "/join/"] : ["/"]);
    }
    expect(robotsOf("join")).toBe("noindex, nofollow");
    expect(groups.at(-1)).toMatch(/^User-agent: \*\n/);
    expect(robots).toContain(`Sitemap: ${SITE}sitemap.xml`);
    const listed = [...shipped("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
    expect(listed).toEqual(["", "practice", "profile", "licences"].map((path) => SITE + path));
    for (const url of listed) expect(closed.filter((path) => new URL(url).pathname.startsWith(path)), url).toEqual([]);
  });

  it("gives answer engines a summary in the form of llmstxt.org", () => {
    const [title, blank, summary] = shipped("llms.txt").replaceAll("\r\n", "\n").split("\n");
    expect([title, blank, summary?.startsWith("> ")]).toEqual(["# Dusk.Chess", "", true]);
    const sections = shipped("llms.txt").split(/^## /m).slice(1);
    expect(sections.length).toBeGreaterThan(1);
    for (const line of sections.flatMap((section) => section.trim().split(/\r?\n/).slice(2))) expect(line).toMatch(/^- \[[^\]]+\]\(https:\/\/[^)]+\): \S/);
  });

  it("presents an independent app everywhere, and nobody's private one", () => {
    const files = filesIn(WEB, /\.(?:tsx?|html|css|txt|xml|md|json)$/);
    expect(files.length).toBeGreaterThan(60);
    const old = /personal[ -]project|\bby[ ]George\b/i;
    expect(files.filter((path) => old.test(readFileSync(path, "utf8"))).map((path) => slash(relative(WEB, path)))).toEqual([]);
    expect(old.test(["a personal", "project"].join(" "))).toBe(true);
    // A word from the poker table, for a fee that isn't there.
    const poker = /\brake\b/i;
    expect(files.filter((path) => poker.test(readFileSync(path, "utf8"))).map((path) => slash(relative(WEB, path)))).toEqual([]);
    expect(poker.test("Zero-ra" + "ke")).toBe(true);
    expect(html).toContain(FOOTER);
    expect(shipped("llms.txt")).toContain("not an official Dusk product");
  });
});

describe("2. dark only, with the notice on both pages", () => {
  const css = read("src/styles.css");
  const { ink = "" } = tokensOf(css, ":root");

  it("names the recovery page by what it gives back", () => {
    expect(read("recover.html")).toContain("<title>Get your $DUSK back · Dusk.Chess</title>");
    expect(PAGE_META.recover.title).toBe("Get your $DUSK back · Dusk.Chess");
  });

  it.each(PAGES)("%s declares a dark page", (page) => {
    expect(read(page)).toContain('<html lang="en" style="color-scheme: dark">');
    expect(read(page)).toContain('<meta name="color-scheme" content="dark" />');
  });

  it("has no light palette and no colour-scheme query", () => {
    const all = [...SOURCES, ...PAGES.map((page) => resolve(WEB, page))];
    expect(all.flatMap((path) => lightProblems(slash(relative(WEB, path)), readFileSync(path, "utf8")))).toEqual([]);
    expect(css.match(/color-scheme:[^;]+/g)).toEqual(["color-scheme: dark"]);
  });

  it.each(["@media (prefers-color-scheme: light) {}", "color-scheme: light dark", '<dusk-connect-button theme="light">', "light-dark(#fff, #000)", '[data-theme="light"] {}', 'root.dataset.theme = "light"'])(
    "notices %s",
    (planted) => {
      expect(lightProblems("x", planted)).not.toEqual([]);
    }
  );

  it("gives every wallet button the dark theme", () => {
    const buttons = SOURCES.flatMap((path) => readFileSync(path, "utf8").match(/<dusk-connect-button[^>]*>/g) ?? []);
    expect(buttons.length).toBeGreaterThan(0);
    for (const each of buttons) expect(each).toContain('theme="dark"');
  });

  it("writes the DC-01 notice once, in the frame that both pages use", () => {
    const holders = SOURCES.filter((path) => readFileSync(path, "utf8").includes(FOOTER)).map((path) => slash(relative(WEB, path)));
    expect(holders).toEqual(["src/components/Frame.tsx"]);
    for (const page of ["src/App.tsx", "src/RecoverApp.tsx"]) expect(read(page), page).toMatch(/<Frame\b/);
    expect(read("src/main.tsx")).toContain("<App />");
    expect(read("src/recover-main.tsx")).toContain("<RecoverApp />");
  });

  it("names every colour in a theme or a board, and mixes everything else from those", () => {
    expect(strayColours(css)).toEqual([]);
    expect(ink).toBe("#0b0e14");
  });

  it.each([".card { color: #fff; }", ".card { --mine: #ffffff; }", ':root { --a: rgba(0, 0, 0, 0.5); }', '[data-theme="arcade"] { --a: linear-gradient(#ffffff, #000000); }', "@media (x) { a { color: hsl(1 2% 3%); } }"])(
    "notices a colour that stands elsewhere: %s",
    (planted) => {
      expect(strayColours(planted)).not.toEqual([]);
    }
  );

  it("has the seven themes of DC-16 and no others, and the page's first script knows the same ones", () => {
    const ids = SITE_THEMES.map(({ id }) => id);
    expect(ids).toEqual(["arcade", "classic", "obsidian", "hearth", "tactical", "cyber", "grandmaster"]);
    expect([...new Set([...css.matchAll(/data-theme="(\w+)"/g)].map((m) => m[1]))].sort()).toEqual([...ids].sort());
    expect(Object.keys(THEME_PAIRINGS)).toEqual(ids);
    // One script, because the game server allows exactly the ones in this page, and the recovery page has none.
    const inline = (page: string) => [...read(page).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(inline("recover.html")).toEqual([]);
    const [script = "", ...more] = inline("index.html");
    expect(more).toEqual([]);
    expect(script).toContain(`localStorage.getItem("${SITE_THEME_KEY}")`);
    expect(/\^\(\?:([\w|]+)\)\$\/\.test\(theme\) \? theme : "(\w+)"/.exec(script)?.slice(1)).toEqual([ids.join("|"), DEFAULT_SITE_THEME]);
    // Without any script at all the default's colours are there too.
    const colours = Object.entries(tokensOf(css, `[data-theme="${DEFAULT_SITE_THEME}"]`)).filter(([, value]) => value.startsWith("#"));
    expect(colours.length).toBeGreaterThan(15);
    expect(tokensOf(css, ":root")).toMatchObject(Object.fromEntries(colours));
  });

  describe.each(SITE_THEMES.map(({ id }) => id))("the %s theme", (id) => {
    const tokens = tokensOf(css, `[data-theme="${id}"]`);
    const at = (name: string, under: string, least: number): void =>
      expect(contrast(tokens[name]!, tokens[under]!), `${name} on ${under}`).toBeGreaterThanOrEqual(least);
    const GROUNDS = ["bg", "surface", "raised"];

    it("names everything itself, so a preview of it borrows nothing from the page", () => {
      expect(Object.keys(tokens).sort()).toEqual(Object.keys(tokensOf(css, '[data-theme="classic"]')).sort());
    });

    it("is dark", () => {
      expect(contrast(tokens.bg!, "#000000")).toBeLessThan(1.5);
      for (const under of GROUNDS) expect(contrast(tokens[under]!, "#ffffff"), under).toBeGreaterThan(9);
    });

    it("keeps text at 4.5:1 and the edges of controls at 3:1 on everything they stand on", () => {
      for (const under of GROUNDS) {
        for (const name of ["text", "muted", "accent", "highlight", "success", "warning", "danger"]) at(name, under, 4.5);
        at("border", under, 3);
      }
      for (const filled of ["accent", "gleam", "warning", "success"]) at("on-accent", filled, 4.5);
      for (const wash of ["success-wash", "danger-wash"]) for (const name of ["text", "muted"]) at(name, wash, 4.5);
      at("danger", "danger-wash", 4.5);
      at("success", "success-wash", 4.5);
    });
  });

  it.each<[BoardId, light: string, dark: string, least: number]>([
    ["arcade", "#d4f2df", "#4e9e79", 5.5],
    ["green", "#ebecd0", "#779556", 4.5],
    ["walnut", "#f0d9b5", "#b58863", 4.5],
    ["cyber", "#b8d8f0", "#7082c7", 5],
    ["tactical", "#cfd6c9", "#6f856b", 4.8],
    ["dusk", "#b4c2da", "#6b81ab", 4.5],
    ["midnight", "#9ba7b8", "#6c7c92", 4.5],
  ])("keeps the ink readable on both squares of the %s board", (id, light, dark, least) => {
    expect(tokensOf(css, `[data-board="${id}"]`)).toEqual({ "square-light": light, "square-dark": dark });
    expect(contrast(ink, dark), "ink on dark").toBeGreaterThanOrEqual(least);
    expect(contrast(ink, light), "ink on light").toBeGreaterThanOrEqual(7);
    // The two kinds of squares can be told apart, and the light ones are the lighter ones.
    expect(contrast(light, dark)).toBeGreaterThan(1.5);
    expect(contrast(light, "#000000")).toBeGreaterThan(contrast(dark, "#000000"));
  });

  it("has a palette for every board that can be chosen, and would notice one that is too dark for the ink", () => {
    expect([...css.matchAll(/\[data-board="(\w+)"\]/g)].map((m) => m[1])).toEqual(BOARDS.map(({ id }) => id));
    expect(contrast(ink, "#68778c")).toBeLessThan(4.5);
  });

  it("fetches no picture and no typeface from anywhere else", () => {
    expect(css).not.toMatch(/https?:|url\((?!"\.\/art\/)/);
    const art = filesIn(resolve(WEB, "src/art"), /./);
    expect(art.length).toBeGreaterThan(5);
    for (const path of art) {
      expect(css, path).toContain(`url("./art/${slash(relative(resolve(WEB, "src/art"), path))}")`);
      expect(svgProblems(readFileSync(path, "utf8")), path).toEqual([]);
    }
  });

  it("draws the marks on the board in ink alone, and without piece motion when asked", () => {
    const marks = [...css.matchAll(/\.cell\.(?:selected|move|capture|last|check)[^{]*\{([^}]*)\}/g)].map((m) => m[1]!);
    expect(marks).toHaveLength(5);
    for (const rule of marks) {
      expect(rule).toContain("var(--ink)");
      expect(rule).not.toMatch(/var\(--(?!ink|tick)/);
    }
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.piece\.arrives \{\s*animation: none;/);
  });
});

describe("3. licences", () => {
  const all = resolvePackages({ dev: true });
  const shipped = resolvePackages({ dev: false }).filter((p) => !p.workspace);

  it("lets only packages under an allowed licence into apps/web, development tools included", () => {
    expect(all.length).toBeGreaterThan(40);
    expect(all.map((p) => p.name)).toEqual(expect.arrayContaining(["chess.js", "react", "vite", "axe-core", "@duskchess/protocol"]));
    expect(licenceProblems(all)).toEqual([]);
  });

  it.each([
    ["chessground", "GPL-3.0-or-later"],
    ["chessops", "GPL-3.0-or-later"],
    ["stockfish.js", "MIT"],
    ["innocent", "AGPL-3.0-only"],
    ["innocent", "GPL-2.0+"],
    ["innocent", ""],
    ["innocent", "SEE LICENSE IN LICENSE"],
  ])("notices %s under %j", (name, licence) => {
    expect(licenceProblems([{ name, version: "1.0.0", licence, workspace: false }])).toHaveLength(1);
  });

  it("checks raw licence arrays instead of flattened strings", () => {
    expect(
      licenceProblems([{ name: "malformed", version: "1.0.0", licence: "(MIT OR GPL-3.0)", rawLicence: ["(MIT", "GPL-3.0)"], workspace: false }])
    ).toHaveLength(1);
  });

  describe("the release gate's reading of a licence", () => {
    it("allows every one that is really here: the packages, the development tools and the shipped notices", () => {
      const named = [...readFileSync(NOTICES, "utf8").matchAll(/^={78}\r?\n.+ \(([^()]+)\)\r?\n={78}$/gm)].map((m) => m[1]!);
      // Eighteen packages and six sets of pieces.
      expect([shipped.length, named.length]).toEqual([18, 24]);
      const here = [...new Set([...all.filter((p) => !p.workspace).map((p) => p.licence), ...named])].sort();
      expect(here).toEqual(expect.arrayContaining(["Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT", "MPL-2.0", "OFL-1.1"]));
      expect(here.filter((licence) => judgeLicence(licence) !== "allowed")).toEqual([]);
    });

    it.each([
      "0BSD",
      "BlueOak-1.0.0",
      "CC0-1.0",
      "CC-BY-4.0",
      "Unlicense",
      "WTFPL",
      "Zlib",
      "Apache-2.0+",
      "Apache-2.0 WITH LLVM-exception",
      "GPL-3.0-only OR MIT",
      "(MIT OR GPL-3.0-or-later)",
      "GPL-2.0+ OR BSD-3-Clause",
      "GPL-2.0-only WITH Classpath-exception-2.0 OR MIT",
      "MIT AND (ISC OR AGPL-3.0-only)",
      " ( MIT  AND\tISC ) ",
      // AND binds before OR.
      "MIT OR ISC AND GPL-3.0-only",
      { type: "MIT", url: "https://x.example" },
      [{ type: "GPL-2.0" }, { type: "MIT" }],
      ["MIT", "Apache-2.0"],
    ])("allows %j", (licence) => {
      expect(judgeLicence(licence)).toBe("allowed");
    });

    it.each([
      "GPL-3.0",
      "GPL-2.0+",
      "GPL-3.0-only",
      "GPL-3.0-or-later",
      "AGPL-3.0-only",
      "LGPL-3.0-or-later",
      "(GPL-2.0 OR AGPL-3.0)",
      "MIT AND AGPL-3.0",
      "(MIT OR ISC) AND GPL-3.0-only",
      "GPL-3.0-only WITH Classpath-exception-2.0",
      { type: "AGPL-3.0" },
      [{ type: "GPL-2.0" }, { type: "GPL-3.0" }],
    ])("refuses %j", (licence) => {
      expect(judgeLicence(licence)).toBe("refused");
    });

    it.each([
      // A name that nobody knows, also beside one that would do.
      "garbage",
      "GPL-3.0-only OR garbage",
      "MIT OR garbage",
      "MIT AND garbage",
      "GPL-3.0 OR NOASSERTION",
      "MIT OR NOASSERTION",
      "MIT OR NONE",
      "MIT OR UNLICENSED",
      "NOASSERTION",
      "NONE",
      "UNLICENSED",
      "SEE LICENSE IN LICENSE",
      "LicenseRef-mine",
      "MIT OR LicenseRef-mine",
      // Half an exception, or one that isn't one.
      "MIT WITH",
      "WITH",
      "WITH LLVM-exception",
      "AGPL-3.0-only OR WITH",
      "Apache-2.0 WITH garbage",
      "Apache-2.0 WITH MIT",
      "Apache-2.0 WITH OR MIT",
      "Apache-2.0 WITH LLVM-exception LLVM-exception",
      "(Apache-2.0) WITH LLVM-exception",
      "LLVM-exception",
      // Operators with nothing beside them, and brackets with no partner.
      "MIT OR",
      "OR MIT",
      "AND",
      "MIT AND",
      "MIT OR OR ISC",
      "MIT OR AND ISC",
      "MIT ISC",
      "(MIT",
      "MIT)",
      "()",
      "MIT OR ()",
      // Words for people, and ways of writing it that SPDX doesn't have.
      "GPL-3.0 or later",
      "GPL-3.0-only or MIT",
      "MIT and ISC",
      "MIT or ISC",
      "mit",
      "MIT/Apache-2.0",
      "MIT, ISC",
      "MIT++",
      "MIT +",
      "GPL-3.0-only+",
      "GPL-3.0-or-later+",
      "GNU General Public License",
      "MIT License",
      // No licence at all.
      "",
      "  ",
      undefined,
      null,
      true,
      3,
      {},
      { type: null },
      { type: "MIT OR garbage" },
      [],
      ["MIT", "garbage"],
      ["MIT", {}],
    ])("can't read %j, and never takes it for a yes", (licence) => {
      expect(judgeLicence(licence)).toBe("unreadable");
    });
  });

  it("ships the full text of every licence, up to date", () => {
    expect(readFileSync(NOTICES, "utf8").replaceAll("\r\n", "\n")).toBe(notices());
    for (const { name, version } of shipped) expect(notices(), name).toContain(`${name} ${version} (`);
  });

  it("names the right versions and licences on /licences", () => {
    for (const { name, version, licence, packages } of LICENSED) {
      if (packages) continue;
      const found = shipped.find((p) => p.name === name || p.name === name.toLowerCase());
      expect([found?.version, found?.licence], name).toEqual([version, licence]);
    }
  });

  it("ships only typefaces under the OFL, each one used by the styles and named on /licences", () => {
    const fonts = shipped.filter((p) => p.name.startsWith("@fontsource/"));
    expect(fonts.map((f) => f.name)).toEqual(
      ["chakra-petch", "fraunces", "ibm-plex-mono", "ibm-plex-sans", "oxanium", "playfair-display", "space-grotesk"].map((name) => `@fontsource/${name}`)
    );
    expect(LICENSED.flatMap(({ packages = [] }) => packages).sort()).toEqual(fonts.map((f) => f.name));
    const imported = [...read("src/styles.css").matchAll(/@import "(@fontsource\/[\w-]+)\/latin-\d00\.css";/g)].map((m) => m[1]);
    expect([...new Set(imported)].sort()).toEqual(fonts.map((f) => f.name));
    for (const font of fonts) {
      const row = LICENSED.find(({ packages }) => packages?.includes(font.name));
      expect([font.licence, row?.licence, row?.version], font.name).toEqual(["OFL-1.1", "OFL-1.1", `Fontsource ${font.version.slice(0, 3)}`]);
      expect(notices(), font.name).toContain(`${font.name} ${font.version} (OFL-1.1)`);
    }
  });

  it("has all twelve pieces, unchanged since they were checked, with their licence and source", () => {
    const folder = resolve(WEB, "public/pieces/cburnett");
    const source = readFileSync(resolve(folder, "SOURCE.md"), "utf8");
    const pinned = [...source.matchAll(/^\| `(Chess_\w+\.svg)` \|.*\| `([0-9a-f]{40})` \| `([0-9a-f]{64})` \|$/gm)];
    const expected = ["d", "l"].flatMap((side) => ["b", "k", "n", "p", "q", "r"].map((piece) => `Chess_${piece}${side}t45.svg`)).sort();
    expect(pinned.map((m) => m[1]).sort()).toEqual(expected);
    expect(readdirSync(folder).sort()).toEqual([...expected, "LICENSE", "SOURCE.md"].sort());
    for (const [, name = "", , hash] of pinned) {
      expect(sha256(resolve(folder, name)), name).toBe(hash);
      const svg = readFileSync(resolve(folder, name), "utf8");
      expect(svgProblems(svg), name).toEqual([]);
      expect(source).toContain(`https://commons.wikimedia.org/wiki/File:${name}`);
    }
    const licence = readFileSync(resolve(folder, "LICENSE"), "utf8");
    expect(licence).toContain("Colin M.L. Burnett");
    expect(licence).toContain("Neither the name of The author nor the names of its contributors");
  });
});

describe("the other five sets of pieces", () => {
  const NAMES = ["b", "w"].flatMap((side) => ["B", "K", "N", "P", "Q", "R"].map((piece) => `${side}${piece}.svg`)).sort();

  it.each([
    ["pixel", "Dusk.Chess contributors", /Apache License\s+Version 2\.0/, "Apache-2.0"],
    ["neon", "Dusk.Chess contributors", /Apache License\s+Version 2\.0/, "Apache-2.0"],
    ["chessnut", "Alexis Luengas", /Apache License\s+Version 2\.0/, "Apache-2.0"],
    ["spatial", "Maurizio Monge", /MIT License[\s\S]*Maurizio Monge/, "MIT"],
    ["fantasy", "Maurizio Monge", /MIT License[\s\S]*Maurizio Monge/, "MIT"],
  ])("%s has its twelve files, unchanged since they were checked, with their licence and source", (set, author, licence, name) => {
    const folder = resolve(WEB, "public/pieces", set);
    const source = readFileSync(resolve(folder, "SOURCE.md"), "utf8");
    const pinned = [...source.matchAll(/^\| `(\w+\.svg)` \| <https:[^>]+> \| `([0-9a-f]{64})` \|\r?$/gm)];
    expect(pinned.map((m) => m[1]).sort()).toEqual(NAMES);
    expect(readdirSync(folder).sort()).toEqual([...NAMES, "LICENSE", "SOURCE.md"].sort());
    for (const [, file = "", hash] of pinned) {
      expect(sha256(resolve(folder, file)), file).toBe(hash);
      expect(svgProblems(readFileSync(resolve(folder, file), "utf8")), file).toEqual([]);
    }
    expect(source).toContain(author);
    expect(source).toContain(name);
    expect(readFileSync(resolve(folder, "LICENSE"), "utf8")).toMatch(licence);
    expect(PIECES.find(({ id }) => id === set)).toMatchObject({ author, licence: name });
  });

  it("and there are no sets without a place on /licences, in the notices and on the profile page", () => {
    const folders = readdirSync(resolve(WEB, "public/pieces")).sort();
    expect(folders).toEqual(PIECE_SETS.map(({ id }) => id).sort());
    expect(folders).toEqual(PIECES.map(({ id }) => id).sort());
    for (const { author, licence } of PIECES) expect(notices()).toMatch(new RegExp(`Chess pieces .*${author.replaceAll(".", "\\.")} \\(${licence}\\)`));
  });

  it.each([
    ["a script", "<svg><script>1</script></svg>"],
    ["a handler", '<svg onload="x()"></svg>'],
    ["foreign content", "<svg><foreignObject/></svg>"],
    ["an entity", '<!DOCTYPE svg [<!ENTITY a "b">]><svg></svg>'],
    ["a link to elsewhere", '<svg><use xlink:href="https://x.example/a.svg#b"/></svg>'],
    ["a script address", '<svg><a href="javascript:x()"/></svg>'],
    ["embedded data", '<svg><image href="data:image/png;base64,AA"/></svg>'],
    ["a style from elsewhere", "<svg><style>@import url(//x.example/a.css)</style></svg>"],
  ])("would notice %s in a drawing", (_, svg) => {
    expect(svgProblems(svg)).not.toEqual([]);
  });

  it("allows a gradient that points inside the same file", () => {
    expect(svgProblems('<svg><linearGradient xlink:href="#a"/><path fill="url(#a)"/></svg>')).toEqual([]);
  });
});

describe("4. the shipped drivers are the built ones", () => {
  const artifacts = resolve(REPO, "contracts/chess-escrow/artifacts");
  const shipped = (name: string): string => resolve(WEB, "public/drivers", name);

  it("for Phase 0, byte for byte as deployed", () => {
    const original = resolve(artifacts, "deployed/phase0/chess_escrow_p0_driver.wasm");
    expect(existsSync(original) && existsSync(shipped("chess_escrow_p0_driver.wasm"))).toBe(true);
    expect(sha256(shipped("chess_escrow_p0_driver.wasm"))).toBe("92c3a18a22ab50853e87c6b951a30f7110519b9ff23969e8acd39eefdca2fd92");
    expect(PHASE0_DRIVER_SHA256).toBe(sha256(original));
  });

  it("for Phase 1, byte for byte as in the manifest", () => {
    const manifest = JSON.parse(readFileSync(resolve(artifacts, "manifest.json"), "utf8")) as Record<string, { sha256: string; bytes: number }>;
    const built = manifest["chess_escrow_data_driver.wasm"];
    expect(built?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256(shipped("chess_escrow_p1_driver.wasm"))).toBe(built?.sha256);
    expect(readFileSync(shipped("chess_escrow_p1_driver.wasm")).length).toBe(built?.bytes);
    expect(PHASE1_DRIVER_SHA256).toBe(built?.sha256);
    expect(sha256(resolve(artifacts, "chess_escrow_data_driver.wasm"))).toBe(built?.sha256);
  });

  it("and there are no others", () => {
    expect(readdirSync(resolve(WEB, "public/drivers")).sort()).toEqual(["chess_escrow_p0_driver.wasm", "chess_escrow_p1_driver.wasm"]);
  });
});

it("5. Phase 2 stays out: nothing in packages/ or apps/web/src/ mentions the NFT standard", () => {
  const files = [...filesIn(resolve(REPO, "packages"), /\.(?:tsx?|json|md|css|html)$/), ...SOURCES];
  expect(files.length).toBeGreaterThan(40);
  const mentions = (text: string): boolean => /DRC[-_ ]?721/i.test(text);
  expect(files.filter((path) => mentions(readFileSync(path, "utf8"))).map((path) => slash(relative(REPO, path)))).toEqual([]);
  expect(mentions('import { mint } from "./DRC721"')).toBe(true);
});
