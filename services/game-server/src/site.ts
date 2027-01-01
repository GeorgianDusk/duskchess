/** The built web app: its page, and the policy that lets only its own scripts run. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { normalizeInviteCode } from "@duskchess/protocol";

/** Match apps/web/src/lib/route.ts. Only these literal public paths go into canonical links. */
export function pageRoute(path: string): "/" | "/practice" | "/profile" | "/licences" | "/recover" | "private" | null {
  const clean = path.replace(/\/$/, "");
  if (clean === "" || clean === "/index.html") return "/";
  if (clean === "/practice" || clean === "/profile" || clean === "/licences" || clean === "/recover") return clean;
  if (/^\/(play|watch)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i.test(path)) return "private";
  const code = /^\/join\/([^/]+)\/?$/.exec(path)?.[1];
  return code && normalizeInviteCode(code) ? "private" : null;
}

/** Only the executable scripts in our build need permission. In particular JSON-LD is data. */
function executable(attributes: string): boolean {
  if (/\ssrc\s*=/i.test(attributes)) return false;
  const type = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
  const value = (type?.[1] ?? type?.[2] ?? type?.[3] ?? "").trim();
  return !value || /^(?:module|(?:text|application)\/(?:javascript|ecmascript))$/i.test(value);
}

/** Hashes of the page's inline scripts. A browser turns every line break into `\n` before it hashes one. */
const inlineScripts = (html: string): string[] =>
  [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes]) => executable(attributes!))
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
type Route = NonNullable<ReturnType<typeof pageRoute>>;
export type Site = Readonly<{ root: string; page(route: Route): Page }>;
export const isPrivatePage = (route: Route): boolean => route === "private" || route === "/recover";

/** Match the client's metadata before any JavaScript runs. Keep the canonical origin from the build. */
function routeHtml(html: string, route: Route): string {
  if (isPrivatePage(route)) {
    const hidden = html.replace(/(<meta name="robots" content=")[^"]*"/i, '$1noindex, nofollow"');
    return route === "/recover" ? hidden.replace(/<title>[^<]*<\/title>/i, "<title>Get your $DUSK back · Dusk.Chess</title>") : hidden;
  }
  if (route === "/") return html;
  return html.replace(/(<link rel="canonical" href="https:\/\/[^/"]+)\/"/i, `$1${route}"`);
}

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
  const page = (route: Route): Page => {
    try {
      const version = versionNow();
      if (version !== null && version !== known.version) known = read();
    } catch {
      // It went away between the two looks. The next request looks again.
    }
    return { html: routeHtml(known.html, route), policy: known.policy };
  };
  return { root, page };
}

const publicFiles = new Map([
  ["robots.txt", "text/plain; charset=utf-8"],
  ["llms.txt", "text/plain; charset=utf-8"],
  ["licences.txt", "text/plain; charset=utf-8"],
  ["sitemap.xml", "application/xml; charset=utf-8"],
  ["og-card.png", "image/png"],
  ["og-card.jpg", "image/jpeg"],
  ["favicon.ico", "image/x-icon"],
  ["icon.svg", "image/svg+xml"],
]);

/** Only fingerprinted bundles are immutable. Shared cards and crawler files can change at the same URL. */
export function staticHeaders(root: string, path: string): Record<string, string> {
  const file = relative(root, path);
  if (file.startsWith(`assets${sep}`)) return { "cache-control": "public, max-age=31536000, immutable" };
  if (file.endsWith(".html")) return { "cache-control": "no-cache" };
  const type = publicFiles.get(file);
  if (!type) return {};
  return { "content-type": type, "cache-control": `public, max-age=${type.startsWith("image/") ? 86400 : 3600}` };
}
