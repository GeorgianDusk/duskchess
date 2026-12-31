/** Whose word counts for a visitor's address, behind each kind of proxy and behind none. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashIp } from "../src/auth.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { clientAddresses, parseNetwork } from "../src/request.ts";
import { Client, createSchema, ORIGIN, startTestServer, testConfig, type TestServer } from "./helpers.ts";

const env = { DATABASE_URL: "postgresql://x", ALLOWED_ORIGINS: "https://a.example", SERVER_SECRET: "s".repeat(32) };

describe("configuration", () => {
  it("believes nobody unless told to, and knows the older name for Fly.io", () => {
    const trust = (change: Record<string, string>) => loadConfig({ ...env, ...change }).proxyTrust;
    expect(trust({})).toBe("direct");
    expect(trust({ TRUST_FLY_PROXY: "false" })).toBe("direct");
    expect(trust({ TRUST_FLY_PROXY: "true" })).toBe("fly");
    expect(trust({ TRUST_FLY_PROXY: "true", PROXY_TRUST: "fly" })).toBe("fly");
    for (const mode of ["direct", "fly", "caddy", "cloudflare"]) expect(trust({ PROXY_TRUST: mode, TRUST_FLY_PROXY: "false" })).toBe(mode);
    expect(() => trust({ PROXY_TRUST: "nginx" })).toThrow();
    for (const mode of ["direct", "caddy"]) expect(() => trust({ TRUST_FLY_PROXY: "true", PROXY_TRUST: mode })).toThrow(/contradicts/);
  });

  it("takes addresses and networks, and refuses a list that would do nothing", () => {
    const list = (TRUSTED_PROXIES: string, PROXY_TRUST = "caddy") => loadConfig({ ...env, PROXY_TRUST, TRUSTED_PROXIES }).trustedProxies;
    expect(list("10.0.0.0/8, ::1,2001:db8::/32")).toEqual(["10.0.0.0/8", "::1", "2001:db8::/32"]);
    for (const bad of ["10.0.0.0/33", "::1/129", "10.0.0", "proxy.example", "10.0.0.0/8/8", "10.0.0.0/", "fe80::1%eth0"]) expect(() => list(bad)).toThrow(/networks/);
    expect(() => list("10.0.0.0/8", "direct")).toThrow(/PROXY_TRUST/);
    expect(parseNetwork("192.0.2.1")).toEqual({ address: "192.0.2.1", bits: 32, family: "ipv4" });
  });

  it("counts a site that is only on https as a real one, unless this is a test", () => {
    const production = (change: Record<string, string>) => loadConfig({ ...env, ...change }).production;
    expect(production({})).toBe(true);
    expect(production({ NODE_ENV: "development" })).toBe(true);
    expect(production({ NODE_ENV: "test" })).toBe(false);
    expect(production({ NODE_ENV: "production" })).toBe(true);
    for (const ALLOWED_ORIGINS of ["http://localhost:8080", "https://a.example,http://localhost:5173"]) expect(production({ ALLOWED_ORIGINS })).toBe(false);
    expect(testConfig().production).toBe(false);
  });
});

/** Every request here comes from this computer, so that is the peer. */
const PEER = "127.0.0.1";
const REAL = "203.0.113.7";
const LIE = "198.51.100.66";

const cases: [name: string, config: Partial<ServerConfig>, checks: [headers: Record<string, string>, address: string][]][] = [
  [
    "direct",
    { proxyTrust: "direct" },
    [
      [{}, PEER],
      [{ "fly-client-ip": LIE, "cf-connecting-ip": LIE, "x-forwarded-for": LIE, "x-real-ip": LIE }, PEER],
    ],
  ],
  [
    "fly",
    { proxyTrust: "fly" },
    [
      [{ "fly-client-ip": REAL, "cf-connecting-ip": LIE, "x-forwarded-for": LIE }, REAL],
      [{ "fly-client-ip": "2001:db8:1:2::7" }, "2001:db8:1:2::7"],
      [{ "cf-connecting-ip": LIE, "x-forwarded-for": LIE }, PEER],
      [{ "fly-client-ip": "not an address" }, PEER],
      [{ "fly-client-ip": `${REAL}, ${LIE}` }, PEER],
    ],
  ],
  ["fly behind other peers than the listed ones", { proxyTrust: "fly", trustedProxies: ["172.16.0.0/12"] }, [[{ "fly-client-ip": LIE }, PEER]]],
  [
    "caddy",
    { proxyTrust: "caddy" },
    [
      // As deploy/vps sets it: all three hold the one address that Caddy worked out.
      [{ "x-forwarded-for": REAL, "x-real-ip": REAL, "cf-connecting-ip": REAL }, REAL],
      [{ "x-forwarded-for": "2001:db8:1:2::7" }, "2001:db8:1:2::7"],
      // Caddy appends what it saw itself, so whatever a visitor sent stands further left.
      [{ "x-forwarded-for": `${LIE}, ${REAL}` }, REAL],
      [{ "x-forwarded-for": `${LIE}, 10.1.2.3` }, "10.1.2.3"],
      [{ "x-forwarded-for": "unknown" }, PEER],
      [{ "x-forwarded-for": `${REAL}:4711` }, PEER],
      [{ "fly-client-ip": LIE, "cf-connecting-ip": LIE }, PEER],
      [{}, PEER],
    ],
  ],
  [
    "caddy behind another proxy that is listed",
    { proxyTrust: "caddy", trustedProxies: ["10.0.0.0/8"] },
    [
      [{ "x-forwarded-for": `${LIE}, ${REAL}, 10.1.2.3` }, REAL],
      [{ "x-forwarded-for": REAL }, REAL],
    ],
  ],
  [
    "cloudflare",
    { proxyTrust: "cloudflare" },
    [
      // Also when Caddy stands in between and passes it on.
      [{ "cf-connecting-ip": REAL, "x-forwarded-for": LIE, "fly-client-ip": LIE }, REAL],
      [{ "x-forwarded-for": LIE, "fly-client-ip": LIE }, PEER],
      [{ "cf-connecting-ip": "<script>" }, PEER],
    ],
  ],
];

describe.each(cases)("%s", (_, config, checks) => {
  let schema: Awaited<ReturnType<typeof createSchema>>;
  let server: TestServer;
  beforeAll(async () => {
    schema = await createSchema();
    server = await startTestServer(schema.schema, config);
  });
  afterAll(async () => {
    await server.stop();
    await schema.drop();
  });

  it("finds the same address for a page and for a socket", async () => {
    const { serverSecret } = testConfig();
    const storedIs = async (address: string): Promise<boolean> => {
      const { rows } = await server.db.query("SELECT ip_hash FROM sessions ORDER BY created_at DESC LIMIT 1");
      return hashIp(serverSecret, address).equals(rows[0].ip_hash);
    };
    for (const [headers, address] of checks) {
      const client = new Client(server.url);
      const reply = await fetch(`${server.url}/api/session`, { method: "POST", headers: { origin: ORIGIN, ...headers } });
      expect(reply.status).toBe(200);
      client.cookie = reply.headers.getSetCookie()[0]!.split(";")[0]!;
      expect([headers, await storedIs(address)]).toEqual([headers, true]);
      // The socket writes down where it came from as well. The helper's own header says something else, and may only count for Fly.io.
      await server.db.query("UPDATE sessions SET ip_hash = ''::bytea");
      await client.connect({ "fly-client-ip": "", ...headers });
      await expect.poll(async () => [headers, await storedIs(address)]).toEqual([headers, true]);
      await client.leave();
    }
  });
});

it("a peer that has hung up already has no address, and is trusted by nobody", () => {
  for (const mode of ["caddy", "cloudflare"] as const) {
    const { trustProxy, of } = clientAddresses(mode, []);
    expect(trustProxy && trustProxy(undefined)).toBe(false);
    const gone = { raw: { socket: {} }, headers: { "cf-connecting-ip": REAL }, ip: REAL };
    expect(of(gone as unknown as Parameters<typeof of>[0])).toBe("unknown");
  }
});

it("a peer that isn't on the list is taken by its own address, whatever it says", async () => {
  // Nobody can connect to a test from outside, so the peer is made up here.
  const schema = await createSchema();
  const checks = [
    ["caddy", "x-forwarded-for"],
    ["cloudflare", "cf-connecting-ip"],
  ] as const;
  for (const [proxyTrust, header] of checks) {
    const server = await startTestServer(schema.schema, { proxyTrust, trustedProxies: ["10.0.0.0/8"] });
    try {
      const from = async (remoteAddress: string) => {
        await server.app.inject({ method: "POST", url: "/api/session", remoteAddress, headers: { origin: ORIGIN, [header]: REAL } });
        const { rows } = await server.db.query("SELECT ip_hash FROM sessions ORDER BY created_at DESC LIMIT 1");
        return [REAL, remoteAddress].find((address) => hashIp(testConfig().serverSecret, address).equals(rows[0].ip_hash));
      };
      for (const trusted of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.9.8.7", "::ffff:10.9.8.7"]) expect([proxyTrust, await from(trusted)]).toEqual([proxyTrust, REAL]);
      for (const stranger of [LIE, "11.0.0.1", "2001:db8::1", "::ffff:198.51.100.66"]) expect([proxyTrust, await from(stranger)]).toEqual([proxyTrust, stranger]);
    } finally {
      await server.stop();
    }
  }
  await schema.drop();
});
