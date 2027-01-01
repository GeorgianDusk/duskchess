/** What a request says about itself: its path, who sent it, and what of that may go into the log. */
import type { FastifyRequest } from "fastify";
import { BlockList, isIP, isIPv6 } from "node:net";

/** Validate the HTTP authority itself, independently of any forwarding headers. */
export function validHost(host: string | undefined): host is string {
  if (!host || host.length > 260) return false;
  const parts = /^(?:\[([a-f0-9:.]+)\]|([a-z0-9.-]+))(?::(\d{1,5}))?$/i.exec(host);
  if (!parts || (parts[3] && (Number(parts[3]) < 1 || Number(parts[3]) > 65535))) return false;
  if (parts[1]) return isIPv6(parts[1]);
  const name = parts[2]!.replace(/\.$/, "");
  return name.length <= 253 && name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

/**
 * The path as the router reads it. It decodes `/%61pi/session` to `/api/session` before it looks for a route, so
 * nothing here may decide by the undecoded text.
 */
export function pathOf(url: string): string {
  const path = url.split(/[?#]/, 1)[0]!;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** Whoever has an invite code can take the seat, so the log never gets one. It gets no query either. */
export const safeUrl = (url: string): string => pathOf(url).replace(/^(\/(?:api\/invite|join)\/)[^/]+/i, "$1[code]");

/** Replaces Fastify's own serializer, which writes down the client's address. */
export const requestForLog = (request: { method?: string; url?: string }): { method: string | undefined; url: string } => ({
  method: request.method,
  url: safeUrl(request.url ?? ""),
});

// ---------------------------------------------------------------- who sent it

/**
 * Whose word counts for a visitor's address: nobody's (`direct`), Fly.io's `Fly-Client-IP`, Cloudflare's
 * `CF-Connecting-IP`, or the `X-Forwarded-For` of a proxy such as Caddy.
 */
export const PROXY_TRUST = ["direct", "fly", "caddy", "cloudflare"] as const;
export type ProxyTrust = (typeof PROXY_TRUST)[number];

type Network = Readonly<{ address: string; bits: number; family: "ipv4" | "ipv6" }>;

/** `10.0.0.0/8`, or one address as a network of its own. Null for anything else. */
export function parseNetwork(text: string): Network | null {
  const [address = "", bits, ...rest] = text.split("/");
  const version = isIP(address);
  if (!version || rest.length > 0 || address.includes("%")) return null;
  const most = version === 4 ? 32 : 128;
  if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > most)) return null;
  return { address, bits: bits === undefined ? most : Number(bits), family: version === 4 ? "ipv4" : "ipv6" };
}

const LOOPBACK = ["127.0.0.0/8", "::1"];
const HEADER = { fly: "fly-client-ip", cloudflare: "cf-connecting-ip" } as const;

export type ClientAddresses = Readonly<{
  /** For Fastify, which reads `X-Forwarded-For` from right to left and stops at the first address this refuses. */
  trustProxy: false | ((address: string | undefined) => boolean);
  /** The visitor's address, the same for a page, an API call and a WebSocket upgrade. */
  of(request: FastifyRequest): string;
}>;

/**
 * A header counts only in its own mode, only from a peer that is trusted, and only if it holds an address. Otherwise the
 * answer is the peer itself, so a forged or missing header can only ever put someone under the proxy's own limits.
 */
export function clientAddresses(mode: ProxyTrust, trustedProxies: readonly string[]): ClientAddresses {
  const peers = new BlockList();
  for (const each of mode === "caddy" || mode === "cloudflare" ? [...LOOPBACK, ...trustedProxies] : trustedProxies) {
    const network = parseNetwork(each);
    if (!network) throw new RangeError(`${each} isn't an address or a network`);
    peers.addSubnet(network.address, network.bits, network.family);
  }
  // Undefined once the peer has hung up, which can happen while its request is still being read.
  const listed = (address: string | undefined): boolean => {
    const plain = address?.split("%")[0] ?? "";
    const version = isIP(plain);
    return version !== 0 && peers.check(plain, version === 4 ? "ipv4" : "ipv6");
  };
  // Only Fly.io's own proxy reaches an app there, from addresses it doesn't publish. So a list is optional.
  const trusts: typeof listed = mode === "fly" && trustedProxies.length === 0 ? () => true : listed;

  return {
    trustProxy: mode === "caddy" || mode === "cloudflare" ? listed : false,
    of(request) {
      const peer = request.raw.socket.remoteAddress ?? "unknown";
      if (mode === "direct") return peer;
      const said = mode === "caddy" ? request.ip : request.headers[HEADER[mode]];
      return trusts(peer) && typeof said === "string" && isIP(said) ? said : peer;
    },
  };
}
