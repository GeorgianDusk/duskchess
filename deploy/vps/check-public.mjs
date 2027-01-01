/** Read public documents only. No cookies, scripts, redirects, wallet, sessions, health probes or node reads. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const published = "https://duskchess.com";
const args = process.argv.slice(2);
const live = args.length === 1 && args[0] === "--live";
if (!live && !(args.length === 1 && /^http:\/\/127\.0\.0\.1:\d+$/.test(args[0]))) {
  throw new Error("Use node deploy/vps/check-public.mjs http://127.0.0.1:8080 or explicitly select --live");
}
const site = live ? published : args[0];
const paths = ["/", "/practice", "/profile", "/licences"];

async function get(path, type, { status = 200, cache, privatePage = false } = {}) {
  const response = await fetch(site + path, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  const header = (name) => response.headers.get(name);
  assert.equal(response.status, status, path);
  assert.notEqual(header("cf-mitigated"), "challenge", path);
  assert.equal(header("content-type")?.toLowerCase(), type, path);
  const robots = header("x-robots-tag") ?? "";
  if (privatePage) assert.match(robots, /noindex,\s*nofollow/i, path);
  else assert.doesNotMatch(robots, /noindex|none/i, path);
  if (cache) assert.equal(header("cache-control"), cache, path);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(bytes.length > 0, path);
  console.log(response.status, path, header("content-type"), header("cache-control"), header("cf-cache-status") ?? "local");
  return { bytes, text: bytes.toString("utf8"), csp: header("content-security-policy") ?? "" };
}

for (const path of paths) {
  const { text, csp } = await get(path, "text/html; charset=utf-8");
  assert.ok(text.includes(`rel="canonical" href="${published}${path}"`), path);
  assert.doesNotMatch(text, /<meta[^>]+name="robots"[^>]+noindex/i);
  if (path === "/") {
    const description = text.match(/<meta name="description" content="([^"]+)"/i)?.[1];
    assert.match(description, /\bno Dusk\.Chess fee\b/i, "home description");
    assert.doesNotMatch(description, /\brake\b/i, "home description");
  }
  assert.ok(text.includes(`property="og:image" content="${published}/og-card.png"`));
  assert.ok(text.includes('name="twitter:card" content="summary_large_image"'));
  const data = text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(data && JSON.parse(data)["@context"] === "https://schema.org", "JSON-LD");
  const script = text.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(script, "theme bootstrap");
  const hash = (s) => createHash("sha256").update(s.replace(/\r\n?/g, "\n")).digest("base64");
  assert.ok(csp.includes(`'sha256-${hash(script)}'`) && !csp.includes(hash(data)), "unexpected inline CSP");
}

// Consecutive User-agent lines share rules. A new group starts after the first Allow or Disallow.
function checkRobots(text) {
  const groups = new Map();
  let agents = [];
  let hasRules = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const directive = /^(user-agent|allow|disallow):\s*(.*)$/i.exec(line);
    if (!directive) continue;
    const [, name, value] = directive;
    if (name.toLowerCase() === "user-agent") {
      if (hasRules) agents = [];
      agents.push(value.toLowerCase());
      hasRules = false;
      continue;
    }
    hasRules = true;
    for (const agent of agents) {
      if (!groups.has(agent)) groups.set(agent, new Set());
      groups.get(agent).add(name.toLowerCase() + ":" + value);
    }
  }
  const defaults = groups.get("*");
  for (const path of ["/join/", "/api/", "/ws", "/recover"]) {
    assert.ok(defaults?.has("disallow:" + path) && !defaults.has("allow:" + path), "robots.txt must disallow " + path + " for *");
  }
  for (const bot of ["Discordbot", "Twitterbot", "TelegramBot", "Slackbot"]) {
    const rules = groups.get(bot.toLowerCase());
    assert.ok(rules?.has("allow:/join/") && !rules.has("disallow:/join/"), "robots.txt must allow invite previews for " + bot);
  }
}

const plain = "text/plain; charset=utf-8";
const hour = { cache: "public, max-age=3600" };
const day = { cache: "public, max-age=86400" };
const robots = await get("/robots.txt", plain, hour);
assert.ok(robots.text.includes(`Sitemap: ${published}/sitemap.xml`));
assert.doesNotMatch(robots.text, /^Disallow:\s*\/\s*$/im);
checkRobots(robots.text);
const sitemap = await get("/sitemap.xml", "application/xml; charset=utf-8", hour);
for (const path of paths) assert.ok(sitemap.text.includes(`<loc>${published}${path}</loc>`), path);
assert.match((await get("/llms.txt", plain, hour)).text, /Dusk\.Chess/);
await get("/licences.txt", plain, hour);
await get("/icon.svg", "image/svg+xml", day);
const { bytes } = await get("/og-card.png", "image/png", day);
assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1200, 630]);
const invite = await get("/join/7K3MQ9XV2C", "text/html; charset=utf-8", { privatePage: true });
assert.match(invite.text, /<meta name="robots" content="noindex,\s*nofollow"/i, "invite robots metadata");
for (const path of ["/recover", "/recover.html"]) {
  const { text } = await get(path, "text/html; charset=utf-8", { privatePage: true });
  assert.ok(text.includes("<title>Get your $DUSK back · Dusk.Chess</title>"), path + " title");
}
await get("/missing-public-document", "application/json; charset=utf-8", { status: 404, privatePage: true, cache: "no-store" });
if (live) {
  const response = await fetch("https://www.duskchess.com/practice?src=check", { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("location"), published + "/practice?src=check");
  await response.body?.cancel();
}
console.log("Public response checks passed.");
