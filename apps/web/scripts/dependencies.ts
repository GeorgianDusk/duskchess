/** Every package that `apps/web` really resolves, with its licence. Used by the notices file and the licence guard. */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const WEB = resolve(import.meta.dirname, "..");

type Manifest = {
  name: string;
  version: string;
  license?: unknown;
  licenses?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
export type Package = Readonly<{ name: string; version: string; licence: string; rawLicence?: unknown; dir: string; workspace: boolean }>;

const manifestOf = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** Old packages write an object or a list instead of an SPDX expression. */
function licenceOf({ license, licenses }: Manifest): string {
  const text = (value: unknown): string =>
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.map(text).join(" OR ")
        : typeof value === "object" && value !== null && "type" in value
          ? String(value.type)
          : "";
  return text(license ?? licenses);
}

/** Node's own lookup: the nearest `node_modules` going up from the package that asks. */
function find(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const found = join(dir, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return realpathSync(found);
    if (dirname(dir) === dir) return null;
  }
}

/** Follows dependencies from `apps/web`. Development tools count only when asked for. */
export function resolvePackages(options: { dev: boolean }): Package[] {
  const seen = new Map<string, Package>();
  const visit = (dir: string, root: boolean): void => {
    if (seen.has(dir)) return;
    const manifest = manifestOf(dir);
    seen.set(dir, {
      name: manifest.name,
      version: manifest.version,
      licence: licenceOf(manifest),
      rawLicence: manifest.license ?? manifest.licenses,
      dir,
      workspace: manifest.name.startsWith("@duskchess/"),
    });
    const wanted = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...(root && options.dev ? manifest.devDependencies : {}),
    };
    for (const name of Object.keys(wanted)) {
      const found = find(name, dir);
      if (found) visit(found, false);
      // An optional package for another platform isn't installed. Anything else has to be here.
      else if (!(name in (manifest.optionalDependencies ?? {}))) throw new Error(`${manifest.name} needs ${name}, which isn't installed`);
    }
  };
  visit(realpathSync(WEB), true);
  return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function licenceText(dir: string): string | null {
  const file = readdirSync(dir).find((name) => /^licen[cs]e(?:\.(?:md|txt))?$/i.test(name));
  return file ? readFileSync(join(dir, file), "utf8").replaceAll("\r\n", "\n").trim() : null;
}
