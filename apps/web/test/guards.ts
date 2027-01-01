/** The rules behind `guards.test.ts`. Each returns what is wrong, so a test can also show that it notices. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
// @ts-expect-error A plain script without types. Importing it runs none of its gates.
import { judgeLicence as judge } from "../../../deploy/scripts/check-release-gates.mjs";
import type { Package } from "../scripts/dependencies";

export const WEB = resolve(import.meta.dirname, "..");
export const REPO = resolve(WEB, "../..");
const ESCROW = resolve(REPO, "packages/escrow-client");

export const slash = (path: string): string => path.replaceAll("\\", "/");

/** Every file below a folder that a person wrote. */
export function filesIn(folder: string, pattern: RegExp): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return ["node_modules", "dist"].includes(entry.name) ? [] : filesIn(path, pattern);
    return pattern.test(entry.name) ? [path] : [];
  });
}

export type Graph = Readonly<{ files: ReadonlyMap<string, string>; packages: ReadonlySet<string> }>;

/** Every source file reachable from an entry, through `@duskchess/escrow-client` too, plus every other package. */
export function importsFrom(entry: string): Graph {
  const files = new Map<string, string>();
  const packages = new Set<string>();
  const visit = (path: string): void => {
    if (files.has(path)) return;
    const source = readFileSync(path, "utf8");
    files.set(path, source);
    for (const [, name = ""] of source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      if (name === "@duskchess/escrow-client") visit(resolve(ESCROW, "src/index.ts"));
      else if (name.startsWith("#") && path.startsWith(ESCROW)) visit(resolve(ESCROW, `src/${name.slice(1)}.ts`));
      else if (name.startsWith(".")) {
        const base = resolve(dirname(path), name);
        const found = [base, `${base}.ts`, `${base}.tsx`].find((p) => /\.\w+$/.test(p) && existsSync(p));
        if (!found) throw new Error(`Can't resolve ${name} from ${path}`);
        visit(found);
      } else packages.add(name);
    }
  };
  visit(resolve(WEB, entry));
  return { files, packages };
}

const RECOVERY_PACKAGES =
  /^(?:react|react-dom\/client|@dusk-network\/(?:connect(?:\/ui)?|dusk-node)|@fontsource\/[\w-]+\/latin-\d+\.css)$/;
/** Ways to reach anything except through the Dusk SDK. */
const NETWORK = /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|["'`](?:\.?\/)?(?:api|ws)(?:\/|["'`])/;

/** §2.9: the recovery page knows no server and no host but the Dusk node. */
export function recoveryProblems({ files, packages }: Graph, allowedHosts: readonly string[]): string[] {
  const problems = [...packages].filter((name) => !RECOVERY_PACKAGES.test(name)).map((name) => `imports ${name}`);
  for (const [path, source] of files) {
    const name = slash(relative(REPO, path));
    if (!/^(?:apps\/web\/src|packages\/escrow-client\/src)\//.test(name)) problems.push(`reaches ${name}`);
    if (/(?:^|\/)(?:server|game|staked|backend)\/|protocol|game-record/i.test(name)) problems.push(`reaches ${name}`);
    const network = NETWORK.exec(source);
    if (network) problems.push(`${name} uses ${network[0]}`);
    for (const url of source.match(/\b(?:https?|wss?):\/\/[^\s"'`)]+/g) ?? []) {
      if (!allowedHosts.includes(url)) problems.push(`${name} names ${url}`);
    }
    for (const [, variable] of source.matchAll(/import\.meta\.env\.(VITE_\w+)/g)) {
      if (variable !== "VITE_ESCROW_CONTRACT_ID") problems.push(`${name} reads ${variable}`);
    }
  }
  return problems;
}

/** DC-02, for one file. A theme may have any name that isn't light, and `guards.test.ts` measures how dark each one is. */
export function lightProblems(name: string, source: string): string[] {
  const found = source.match(
    /prefers-color-scheme|color-scheme:\s*(?:light|normal|only|dark light|light dark)|light-dark\(|theme\s*=\s*["'{]+(?:light|auto)|setTheme|toggleTheme/gi
  );
  return (found ?? []).map((what) => `${name} has ${what}`);
}

export const BANNED = /^(?:chessground|chessops|stockfish|lila|cm-chessboard-gpl|@lichess-org\/|stockfish[.-])/i;

/** What the release gate makes of a licence, so that these tests and the gate can't disagree. */
export const judgeLicence: (licence: unknown) => "allowed" | "refused" | "unreadable" = judge;

export const licenceProblems = (packages: readonly Pick<Package, "name" | "version" | "licence" | "rawLicence" | "workspace">[]): string[] =>
  packages
    .filter((p) => !p.workspace && (BANNED.test(p.name) || judgeLicence("rawLicence" in p ? p.rawLicence : p.licence) !== "allowed"))
    .map((p) => `${p.name}@${p.version} is ${p.licence || "without a licence"}`);

const withoutComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, "");
/** Every rule without rules inside it, as its selectors and what it declares. */
const rulesOf = (css: string): { selectors: string[]; body: string }[] =>
  [...withoutComments(css).matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(([, selectors = "", body = ""]) => ({ selectors: selectors.split(",").map((each) => each.trim()), body }));

/** What the rules for exactly this selector set, such as `[data-theme="arcade"]`. */
export function tokensOf(css: string, selector: string): Record<string, string> {
  const own = rulesOf(css).filter(({ selectors }) => selectors.includes(selector));
  return Object.fromEntries(own.flatMap(({ body }) => [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()])));
}

/** Colours anywhere but in a variable of the root, a theme or a board. */
export function strayColours(css: string): string[] {
  const COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch)a?\([^)]*\)?/gi;
  return rulesOf(css).flatMap(({ selectors, body }) => {
    const isPalette = selectors.every((each) => /^(?::root|\[data-(?:theme|board)="\w+"\])$/.test(each));
    return (isPalette ? body.replace(/--[\w-]+:\s*#[0-9a-f]{6};/g, "") : body).match(COLOUR)?.map((what) => `${selectors.join(", ")} has ${what}`) ?? [];
  });
}

/** WCAG contrast of two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r = 0, g = 0, blue = 0] = [1, 3, 5].map((at) => {
      const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  };
  const [light = 0, dark = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** A drawing that can run something or reach outside its own file. A gradient may point at another one in it. */
export function svgProblems(svg: string): string[] {
  const problems = (svg.match(/<script|<foreignObject|\son\w+\s*=|<!ENTITY|javascript:|data:|@import/gi) ?? []).map((what) => `has ${what.trim()}`);
  for (const [, target = ""] of svg.matchAll(/href\s*=\s*["']?([^"'\s>]*)/gi)) if (!target.startsWith("#")) problems.push(`links to ${target}`);
  for (const [, target = ""] of svg.matchAll(/url\(\s*["']?([^"')]*)/gi)) if (!target.startsWith("#")) problems.push(`loads ${target}`);
  if (!/<svg[\s\S]*<\/svg>\s*$/.test(svg)) problems.push("isn't a whole drawing");
  return problems;
}
