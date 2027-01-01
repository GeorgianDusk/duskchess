/** What every answer carries, how paths are read, the page and its policy, new sessions, and stopping. */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import { contentSecurityPolicy } from "../src/site.ts";
import { CASUAL, Client, createSchema, fakeVerifier, nextIp, ORIGIN, startTestServer, walletLogin, type TestServer } from "./helpers.ts";

const EVIL = "https://evil.example";
const SCRIPT = "\n  var first = 1;\n";
const DATA = '{"@context":"https://schema.org","@type":"WebApplication"}';
const RECOVERY_TITLE = "<title>Get your $DUSK back · Dusk.Chess</title>";
const pageWith = (script: string, asset: string): string =>
  `<!doctype html><html><head><meta charset="utf-8" /><link rel="canonical" href="https://duskchess.test/" />` +
  `<title>Dusk.Chess</title><meta name="robots" content="index, follow" /><script type="application/ld+json">${DATA}</script>` +
  `<script>${script}</script><script type="module" crossorigin src="./assets/${asset}"></script></head><body></body></html>`;
const hashOf = (script: string): string => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
const files = [
  ["robots.txt", "text/plain; charset=utf-8", 3600],
  ["llms.txt", "text/plain; charset=utf-8", 3600],
  ["licences.txt", "text/plain; charset=utf-8", 3600],
  ["sitemap.xml", "application/xml; charset=utf-8", 3600],
  ["og-card.png", "image/png", 86400],
  ["og-card.jpg", "image/jpeg", 86400],
  ["favicon.ico", "image/x-icon", 86400],
  ["icon.svg", "image/svg+xml", 86400],
] as const;

let schema: Awaited<ReturnType<typeof createSchema>>;
let server: TestServer;
let pages: string;
const lines: string[] = [];
beforeAll(async () => {
  schema = await createSchema();
  pages = await mkdtemp(join(tmpdir(), "duskchess-web-"));
  await mkdir(join(pages, "assets"));
  // As Git checks it out on Windows.
  await writeFile(join(pages, "index.html"), pageWith(SCRIPT.replaceAll("\n", "\r\n"), "index-one.js"));
  await writeFile(join(pages, "recover.html"), RECOVERY_TITLE);
  for (const [file] of files) await writeFile(join(pages, file), file);
  await writeFile(join(pages, ".env"), "fixture");
  await mkdir(join(pages, ".git"));
  await writeFile(join(pages, ".git", "config"), "fixture");
  await writeFile(join(pages, "assets", "index-one.js"), "export {};");
  server = await startTestServer(
    schema.schema,
    { production: true, webDist: pages },
    { verifySignature: fakeVerifier, logger: { write: (line) => void lines.push(line) } }
  );
});
afterAll(async () => {
  await server.stop();
  await schema.drop();
  await rm(pages, { recursive: true });
});

const HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin-allow-popups",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};
/** `fetch` would tidy up some of these paths before it sends them. */
const ask = (url: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" | "POST" | "PATCH" = "GET") =>
  server.app.inject({ method, url, headers: { "fly-client-ip": nextIp(), ...headers } });

describe("a path of the API", () => {
  const spellings = ["/api/session", "/%61pi/session", "/a%70i/session", "/%61%70%69/%73ession"];

  it.each(spellings)("%s is one, however it is written: origin, limits and caching", async (url) => {
    for (const headers of [{}, { origin: EVIL }, { origin: "null" }] as Record<string, string>[]) {
      const refused = await ask(url, headers, "POST");
      expect([refused.statusCode, refused.json(), refused.headers["cache-control"], refused.headers["set-cookie"]]).toEqual([403, { error: "BAD_ORIGIN" }, "no-store", undefined]);
    }
    const profile = await ask(url.replace(/[^/]+$/, "profile"), { origin: EVIL }, "PATCH");
    expect([profile.statusCode, profile.json(), profile.headers["cache-control"]]).toEqual([403, { error: "BAD_ORIGIN" }, "no-store"]);

    const ip = nextIp();
    const one = { origin: ORIGIN, "fly-client-ip": ip };
    const first = await ask(url, one, "POST");
    expect([first.statusCode, first.headers["cache-control"]]).toEqual([200, "no-store"]);
    expect(first.headers["x-robots-tag"]).toBe("noindex, nofollow");
    const rest = await Promise.all(Array.from({ length: 34 }, () => ask(url.replace(/[^/]+$/, "profile"), one, "PATCH")));
    const limited = rest.filter((reply) => reply.statusCode === 429);
    expect(limited.length).toBeGreaterThanOrEqual(3);
    expect(limited[0]!.json()).toMatchObject({ error: "RATE_LIMITED", retryAfterMs: expect.any(Number) });
    // One allowance for all spellings.
    for (const other of spellings) expect((await ask(other, one, "POST")).statusCode).toBe(429);
  });

  it("is never answered with the page, and neither is the socket's", async () => {
    for (const url of ["/api/nothing", "/%61pi/nothing", "/%61pi/", "/ws/nothing", "/%77s/nothing"]) {
      const reply = await ask(url);
      expect([url, reply.statusCode, reply.json()]).toEqual([url, 404, { error: "NOT_FOUND" }]);
    }
    for (const url of ["/ws", "/%77s"]) expect((await ask(url)).json()).toEqual({ error: "BAD_ORIGIN" });
  });
});

it("sends every header with every answer, also when the path makes no sense", async () => {
  const expected = { ...HEADERS, "content-security-policy": expect.stringContaining("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'") };
  const answers = [
    ["/", 200],
    ["/healthz", 200],
    ["/join/7K3MQ9XV2C", 200],
    ["/missing.js", 404],
    ["/api/nothing", 404],
    ["/api/%", 400],
    ["/%", 400],
    ["/%ff", 400],
    ["/api/invite/%E0%A4%A", 400],
    [`/api/invite/${"A".repeat(200)}`, 404],
    ["/api/auth/challenge", 401],
  ] as const;
  for (const [url, status] of answers) {
    const reply = await ask(url, { origin: ORIGIN });
    expect([url, reply.statusCode]).toEqual([url, status]);
    expect(reply.headers).toMatchObject(expected);
    if (status >= 400 || url === "/healthz") expect(reply.headers).toMatchObject({ "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" });
    if (status === 400) expect(reply.json()).toEqual({ error: "BAD_REQUEST" });
  }
});

describe("the page", () => {
  const policyOf = async (url = "/") => (await ask(url)).headers["content-security-policy"];

  it("may run its own scripts and the one inside it, and nothing else", async () => {
    const policy =
      `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' ${hashOf(SCRIPT)}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; ` +
      "connect-src 'self' ws: wss: https: http://localhost:* http://127.0.0.1:*; object-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'";
    expect(await policyOf()).toBe(policy);
    expect(await policyOf("/practice")).toBe(policy);
  });

  it("has a policy without a hash when nothing is inline", () => {
    const bare = "script-src 'self' 'wasm-unsafe-eval'; style-src";
    expect(contentSecurityPolicy(null)).toContain(bare);
    expect(contentSecurityPolicy('<script type="module" crossorigin src="./a.js"></script>')).toContain(bare);
    const two = contentSecurityPolicy("<SCRIPT>a</SCRIPT><script data-src='x'>b</script ><script>a</script>");
    expect(two).toContain(`'wasm-unsafe-eval' ${hashOf("a")} ${hashOf("b")}; style-src`);
  });

  it("keeps structured data in the HTML without granting it permission to execute", async () => {
    const page = await ask("/");
    expect(page.body).toContain(DATA);
    expect(page.headers["content-security-policy"]).not.toContain(hashOf(DATA));
    const scripts = "<script TYPE = 'application/ld+json'>data</script><script type=module>a</script><script type='text/javascript'>b</script>";
    expect(contentSecurityPolicy(scripts)).toContain(`'wasm-unsafe-eval' ${hashOf("a")} ${hashOf("b")}; style-src`);
  });

  it.each(files)("serves %s as a public file, also to HEAD requests", async (file, type, seconds) => {
    for (const method of ["GET", "HEAD"] as const) {
      const reply = await ask(`/${file}?v=1`, {}, method);
      expect(reply.statusCode).toBe(200);
      expect(reply.headers).toMatchObject({ "content-type": type, "cache-control": `public, max-age=${seconds}` });
      expect(reply.headers["x-robots-tag"]).toBeUndefined();
      expect(reply.body).toBe(method === "GET" ? file : "");
    }
  });

  it("serves the same public content to search, answer and preview readers without a session", async () => {
    const readers = ["Discordbot", "Twitterbot", "TelegramBot", "Slackbot", "Googlebot", "Bingbot", "OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "PerplexityBot"];
    for (const path of ["/", "/practice", "/profile", "/licences", "/robots.txt", "/sitemap.xml", "/llms.txt", "/og-card.png"]) {
      const standard = await ask(path);
      for (const reader of readers) {
        const reply = await ask(path, { "user-agent": reader });
        expect([reader, path, reply.statusCode, reply.body]).toEqual([reader, path, 200, standard.body]);
        expect(reply.headers["x-robots-tag"]).toBeUndefined();
        expect(reply.headers["set-cookie"]).toBeUndefined();
      }
    }
  });

  it("indexes only public pages and preserves the standalone recovery document", async () => {
    const id = "00112233-4455-4677-8899-aabbccddeeff";
    const publicPages = ["/", "/index.html", "/practice", "/profile?tab=board", "/licences/"];
    const privatePages = [`/play/${id}`, `/watch/${id}/`, "/join/7K3MQ9XV2C", "/%6aoin/7K3MQ9XV2C", "/recover", "/recover.html"];
    for (const path of [...publicPages, ...privatePages]) {
      for (const method of ["GET", "HEAD"] as const) {
        const reply = await ask(path, {}, method);
        expect([path, reply.statusCode, reply.headers["cache-control"]]).toEqual([path, 200, "no-cache"]);
        expect(reply.headers["x-robots-tag"]).toBe(privatePages.includes(path) ? "noindex, nofollow" : undefined);
        if (method === "HEAD") expect(reply.body).toBe("");
        else expect(reply.body).toContain(path === "/recover.html" ? RECOVERY_TITLE : DATA);
      }
    }
  });

  it("serves the public canonical URLs and private robots metadata without running JavaScript", async () => {
    for (const route of ["/practice", "/profile", "/licences"]) {
      const { body } = await ask(`${route}/?source=link`, { host: "other.example" });
      expect(body).toContain(`rel="canonical" href="https://duskchess.test${route}"`);
    }
    for (const route of ["/recover", "/recover/"]) {
      const { body } = await ask(route);
      expect(body).toContain(RECOVERY_TITLE);
      expect(body).toContain('name="robots" content="noindex, nofollow"');
    }
    for (const reader of ["Discordbot", "Twitterbot", "TelegramBot", "Slackbot"]) {
      const reply = await ask("/join/7K3MQ9XV2C", { "user-agent": reader });
      expect(reply.headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(reply.body).toContain('name="robots" content="noindex, nofollow"');
      expect(reply.body).toContain("<title>Dusk.Chess</title>");
    }
  });

  it("never substitutes the page for a missing resource or an unrecognized client route", async () => {
    for (const path of [
      "/.env", "/.git/config", "/wp-login.php", "/xmlrpc.php", "/nonexistent.js", "/missing.css", "/missing.png",
      "/foo/bar/baz", "/nonexistent/deep/unknown-route", "/unknown", "/join/short", "/play/invalid", "/watch/whatever.js",
    ]) {
      const reply = await ask(path);
      expect([path, reply.statusCode, reply.json()]).toEqual([path, 404, { error: "NOT_FOUND" }]);
      expect(reply.headers).toMatchObject({ "x-robots-tag": "noindex, nofollow", "cache-control": "no-store" });
    }
  });

  it("is asked for every time, and files named after their content never again", async () => {
    const cached = async (url: string) => (await ask(url)).headers["cache-control"];
    for (const url of ["/", "/index.html", "/recover.html", "/practice", "/join/7K3MQ9XV2C"]) expect([url, await cached(url)]).toEqual([url, "no-cache"]);
    expect(await cached("/assets/index-one.js")).toBe("public, max-age=31536000, immutable");
    // A file that isn't there yet may be there after the next build.
    expect(await cached("/assets/index-two.js")).toBe("no-store");
  });

  it("follows a new build at once, with its file names and its policy", async () => {
    const join1 = await ask("/join/7K3MQ9XV2C");
    expect(join1.body).toContain("index-one.js");
    expect(join1.body).toContain('<head><base href="/" />');
    const before = await readFile(join(pages, "index.html"), "utf8");
    try {
      await writeFile(join(pages, "index.html"), pageWith("var second = 2;", "index-two.js"));
      for (const url of ["/join/7K3MQ9XV2C", "/practice", "/"]) {
        const reply = await ask(url);
        expect(reply.body).toContain("index-two.js");
        expect(reply.body).not.toContain("index-one.js");
        expect(reply.headers["content-security-policy"]).toContain(hashOf("var second = 2;"));
        expect(reply.headers["content-security-policy"]).not.toContain(hashOf(SCRIPT));
      }
      // A build empties the folder first. Until it is done, the last page is still the best there is.
      await rm(join(pages, "index.html"));
      const between = await ask("/practice");
      expect([between.statusCode, between.body.includes("index-two.js")]).toEqual([200, true]);
    } finally {
      await writeFile(join(pages, "index.html"), before);
    }
    expect((await ask("/practice")).body).toContain("index-one.js");
  });
});

it("rejects malformed hosts and limits the production Caddy site to configured hosts", async () => {
  for (const host of ["user@example.test", "bad host", "example.test:65536", "bad..host", "[invalid]"]) {
    expect([host, (await ask("/", { host })).statusCode]).toEqual([host, 400]);
  }
  const other = await createSchema();
  const caddy = await startTestServer(other.schema, { production: true, proxyTrust: "caddy", webDist: pages });
  try {
    const request = (host: string, url = "/") => caddy.app.inject({ url, headers: { host } });
    expect((await request("DUSKCHESS.TEST:443")).statusCode).toBe(200);
    expect((await request("other.example")).statusCode).toBe(403);
    expect((await request("127.0.0.1:8080", "/healthz")).statusCode).toBe(200);
  } finally {
    await caddy.stop();
    await other.drop();
  }
});

it("rejects a body over 8 KiB before creating a session and treats a plain GET as no upgrade", async () => {
  const result = await server.app.inject({ url: "/api/session", method: "POST", headers: { origin: ORIGIN }, payload: { text: "a".repeat(8192) } });
  expect(result.statusCode).toBe(413);
  expect(result.headers["set-cookie"]).toBeUndefined();
  expect(result.headers).toMatchObject({ "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" });
  expect((await ask("/ws", { origin: ORIGIN })).statusCode).toBe(404);
  await expect(server.app.injectWS("/practice", { headers: { host: "duskchess.test", origin: ORIGIN } })).rejects.toThrow("404");
});

it("gives health checks a separate allowance per network, with a retry time", async () => {
  const headers = { "fly-client-ip": nextIp() };
  const results = await Promise.all(Array.from({ length: 21 }, () => ask("/healthz", headers)));
  expect(results.filter((reply) => reply.statusCode === 200)).toHaveLength(20);
  expect(results.find((reply) => reply.statusCode === 429)?.headers["retry-after"]).toBe("1");
  expect((await ask("/api/session", { ...headers, origin: ORIGIN }, "POST")).statusCode).toBe(200);
  expect((await ask("/healthz")).statusCode).toBe(200);
  await server.clock.advance(1100);
  expect((await ask("/healthz", headers)).statusCode).toBe(200);
});

describe("a session", () => {
  const countOf = async () => Number((await server.db.query("SELECT count(*) AS n FROM sessions")).rows[0].n);

  it("can be started 30 times in 10 minutes from one address, and coming back costs nothing", async () => {
    const ip = nextIp();
    const post = (cookie = "") => ask("/api/session", { origin: ORIGIN, "fly-client-ip": ip, cookie }, "POST");
    const made = await Promise.all(Array.from({ length: 30 }, () => post()));
    expect(made.map((reply) => reply.statusCode)).toEqual(Array(30).fill(200));
    const cookie = String(made[0]!.headers["set-cookie"]).split(";")[0]!;
    // The limit for requests of any kind is another one, and after 10 s it has nothing more to say.
    await server.clock.advance(10_000);
    const before = await countOf();
    const refused = await post();
    expect([refused.statusCode, refused.json().error, refused.headers["set-cookie"]]).toEqual([429, "RATE_LIMITED", undefined]);
    expect(refused.json().retryAfterMs).toBeGreaterThan(1_000);
    for (let i = 0; i < 5; i++) expect((await post(cookie)).statusCode).toBe(200);
    expect(await countOf()).toBe(before);
    // Quiet for a while, but not for long enough to start from the beginning.
    await server.clock.advance(130_000);
    const later = await Promise.all(Array.from({ length: 12 }, () => post()));
    expect(later.filter((reply) => reply.statusCode === 200).length).toBeLessThanOrEqual(8);
    expect((await ask("/api/session", { origin: ORIGIN }, "POST")).statusCode).toBe(200);
  }, 30_000);

  it("lasts 30 days from the last visit, not from the first", async () => {
    const client = new Client(server.url);
    await client.login();
    const cookie = client.cookie;
    const again = await client.http("POST", "/api/session");
    expect(again.headers.get("set-cookie")).toBe(`${cookie}; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax`);
    expect(again.body).toEqual(client.session);
  });

  it("isn't renewed during a login, whose new cookie an older one could replace", async () => {
    const client = await server.client();
    const planted = client.cookie;
    await client.http("GET", "/api/auth/challenge");
    expect((await client.http("POST", "/api/session")).headers.get("set-cookie")).toBeNull();
    await walletLogin(client, "2".repeat(130)).catch(() => {});
    await server.clock.advance(300_100);
    expect((await client.http("POST", "/api/session")).headers.get("set-cookie")).toContain(planted);
  });
});

it("asks the database for the health page once in 2 s, however many people look", async () => {
  const other = await createSchema();
  const quiet = await startTestServer(other.schema);
  const db = quiet.db as unknown as { query: (...args: unknown[]) => Promise<unknown> };
  const { query } = db;
  let asked = 0;
  let down = false;
  db.query = (...args) => {
    if (!String(args[0]).includes("relayer_calls")) return query.apply(quiet.db, args);
    asked++;
    return down ? Promise.reject(new Error("connect ECONNREFUSED")) : query.apply(quiet.db, args);
  };
  const health = async () => (await quiet.app.inject("/healthz")).statusCode;
  try {
    expect(await Promise.all(Array.from({ length: 10 }, health))).toEqual(Array(10).fill(200));
    expect(asked).toBe(1);
    down = true;
    expect(await health()).toBe(200);
    await quiet.clock.advance(2_000);
    expect(await Promise.all([health(), health()])).toEqual([503, 503]);
    expect(asked).toBe(2);
    down = false;
    await quiet.clock.advance(2_000);
    expect(await health()).toBe(200);
  } finally {
    db.query = query;
    await quiet.stop();
    await other.drop();
  }
});

it("logs what was asked, but no address and no invite code", async () => {
  const ip = nextIp();
  const from = lines.length;
  const code = "7K3MQ9XV2C";
  for (const url of [`/api/invite/${code}`, `/%61pi/invite/${code}?again=${code}`, `/join/${code}`, `/API/invite/${code}`]) await ask(url, { "fly-client-ip": ip });
  const log = lines.slice(from).join("");
  expect(log).toContain('"url":"/api/invite/[code]"');
  expect(log).toContain('"url":"/join/[code]"');
  expect(log).not.toContain(code);
  expect(log).not.toContain(ip);
  expect(log).not.toMatch(/remoteAddress|remotePort|127\.0\.0\.1/);
});

it("stops in under a second, whoever is still connected", async () => {
  const other = await createSchema();
  const live = await startTestServer(other.schema);
  try {
    expect([live.app.server.requestTimeout, live.app.server.keepAliveTimeout]).toEqual([15_000, 5_000]);
    // One that keeps its connection, one that never asked anything, and one that doesn't answer the goodbye.
    const client = await live.client();
    await (await fetch(`${live.url}/healthz`)).text();
    const silent = connect((live.app.server.address() as AddressInfo).port, "127.0.0.1").on("error", () => {});
    await once(silent, "connect");
    (client.socket as unknown as { _receiver: { removeAllListeners(event: string): void } })._receiver.removeAllListeners("conclude");
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    const began = performance.now();
    await live.stop();
    expect(performance.now() - began).toBeLessThan(1_000);
    silent.destroy();
  } finally {
    await other.drop();
  }
});

it("starts for casual play with the example file and a secret", async () => {
  const example = parseEnv(await readFile(new URL("../.env.example", import.meta.url), "utf8")) as Record<string, string>;
  const config = loadConfig({ ...example, SERVER_SECRET: "s".repeat(32) });
  expect(config).toMatchObject({ production: false, escrow: null, chainHelper: null, engineToken: null, proxyTrust: "direct", gasRelayerEnabled: false });
  // What the file says about each limit is what the server does without it.
  expect(config.relayLimits).toEqual(loadConfig({ DATABASE_URL: "x", ALLOWED_ORIGINS: ORIGIN, SERVER_SECRET: "s".repeat(32) }).relayLimits);
  expect(CASUAL.kind).toBe("CASUAL");
});
