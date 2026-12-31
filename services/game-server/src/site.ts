/** The built web app: its page, and the policy that lets only its own scripts run. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** Hashes of the page's inline scripts. A browser turns every line break into `\n` before it hashes one. */
const inlineScripts = (html: string): string[] =>
  [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes]) => !/\ssrc\s*=/i.test(attributes!))
    .map(([, , text]) => `'sha256-${createHash("sha256").update(text!.replace(/\r\n?/g, "\n")).digest("base64")}'`);

export const contentSecurityPolicy = (html: string | null): string =>
  [
    "default-src 'self'",
    // The escrow driver is WebAssembly.
    ["script-src 'self' 'wasm-unsafe-eval'", ...new Set(html ? inlineScripts(html) : [])].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    // Visitors may point the page at a Dusk node of their own, also one on their own computer.
    "connect-src 'self' ws: wss: https: http://localhost:* http://127.0.0.1:*",
    "object-src 'none'",
    "frame-src 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

/** `html` is for the paths of the page's own router, such as `/join/:code`. */
export type Page = Readonly<{ html: string; policy: string }>;
export type Site = Readonly<{ root: string; page(): Page }>;

/**
 * Null without a built page. A new build has other file names in its page, so the page is read again whenever the file
 * changes. While a build is replacing it, the last one that was there still counts.
 */
export function openSite(webDist: string | null): Site | null {
  if (!webDist) return null;
  const root = resolve(webDist);
  const file = join(root, "index.html");
  if (!existsSync(file)) return null;
  const versionNow = (): string | null => {
    const now = statSync(file, { throwIfNoEntry: false });
    return now ? `${now.mtimeMs}:${now.size}` : null;
  };
  const read = (): Page & { version: string | null } => {
    const version = versionNow();
    const html = readFileSync(file, "utf8");
    return { version, html: html.replace("<head>", '<head><base href="/" />'), policy: contentSecurityPolicy(html) };
  };
  let known = read();
  const page = (): Page => {
    try {
      const version = versionNow();
      if (version !== null && version !== known.version) known = read();
    } catch {
      // It went away between the two looks. The next request looks again.
    }
    return known;
  };
  return { root, page };
}

/** File names under `assets/` carry a hash of their content. A page names them, so it has to be asked for every time. */
export function cachePolicy(root: string, path: string): string | null {
  if (path.startsWith(join(root, "assets") + (process.platform === "win32" ? "\\" : "/"))) return "public, max-age=31536000, immutable";
  return path.endsWith(".html") ? "no-cache" : null;
}
