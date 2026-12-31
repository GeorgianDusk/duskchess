import { z } from "zod";
import type { HelperCommand } from "./clients.ts";
import { parseNetwork, PROXY_TRUST, type ProxyTrust } from "./request.ts";
import type { RelayLimits } from "./settlement-worker.ts";

const list = z
  .string()
  .default("")
  .transform((text) => text.split(",").map((part) => part.trim()).filter(Boolean));
const flag = z.enum(["true", "false"]).default("false").transform((value) => value === "true");
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const jsonArgs = z
  .string()
  .default("[]")
  .transform((text, ctx) => {
    try {
      return z.array(z.string()).parse(JSON.parse(text));
    } catch {
      ctx.addIssue("must be a JSON array of strings");
      return z.NEVER;
    }
  });
const int = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const env = z.object({
  NODE_ENV: z.string().default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).default(8080),
  DATABASE_URL: z.string().min(1),
  /** Exact origins, comma-separated. The first one is where the site lives. */
  ALLOWED_ORIGINS: list.refine((all) => all.length > 0 && all.every((origin) => URL.parse(origin)?.origin === origin), {
    error: 'must list exact origins, such as "https://duskchess.example"',
  }),
  /** Keys the address hashes and the escrow salts. Changing it orphans both. */
  SERVER_SECRET: z.string().min(32),
  /** The proxy in front, whose word counts for a visitor's address. Without one, a client could forge any such header. */
  PROXY_TRUST: z.enum(PROXY_TRUST).optional(),
  /** Where that proxy connects from, as addresses or networks, comma-separated. `caddy` and `cloudflare` always include this computer. */
  TRUSTED_PROXIES: list.refine((all) => all.every((each) => parseNetwork(each) !== null), {
    error: 'must list addresses or networks, such as "10.0.0.0/8, ::1"',
  }),
  /** The older name for `PROXY_TRUST=fly`. */
  TRUST_FLY_PROXY: flag,
  WEB_DIST: z.string().optional(),
  GEORGE_ACCOUNTS: list,
  PUBLIC_STAKED_LOBBY_ENABLED: flag,

  ENGINE_URL: z.url().optional(),
  /** Needed if the engine worker has one. */
  ENGINE_TOKEN: z.string().optional(),
  CHAIN_HELPER_BIN: z.string().optional(),
  /** Only when the helper needs a launcher, such as `["-d","Ubuntu-24.04","--","/path/to/duskchess-chain-helper"]` for `wsl`. */
  CHAIN_HELPER_ARGS: jsonArgs,
  GAS_RELAYER_ENABLED: flag,
  /** What the gas account pays for. Everything else the players can still do from their own wallets. */
  GAS_RELAY_MIN_ENTRY_LUX: z.string().regex(/^\d{1,19}$/).default("1000000000").transform(BigInt),
  GAS_RELAY_MATCHES_PER_ACCOUNT: int(20),
  GAS_RELAY_CALLS_PER_DAY: int(200),
  NODE_URL: z.url().optional(),
  ESCROW_CONTRACT_ID: hex64.optional(),
  ESCROW_DRIVER_PATH: z.string().optional(),
  ESCROW_DRIVER_SHA256: hex64.optional(),
  SIGNER_URL: z.url().optional(),
  SIGNER_TOKEN: z.string().optional(),
  /** `outage_margin_blocks` of the deployed contract. Review ends this long before the settlement deadline. */
  OUTAGE_MARGIN_BLOCKS: int(2_160),
});

export type EscrowConfig = Readonly<{
  nodeUrl: string;
  contractId: string;
  driverPath: string;
  driverSha256: string;
  signerUrl: string;
  signerToken: string;
}>;

export type ServerConfig = Readonly<{
  production: boolean;
  host: string;
  port: number;
  databaseUrl: string;
  allowedOrigins: readonly string[];
  serverSecret: string;
  proxyTrust: ProxyTrust;
  trustedProxies: readonly string[];
  webDist: string | null;
  georgeAccounts: readonly string[];
  publicStakedLobbyEnabled: boolean;
  engineUrl: string | null;
  engineToken: string | null;
  chainHelper: HelperCommand | null;
  gasRelayerEnabled: boolean;
  relayLimits: RelayLimits;
  /** Null means staked play is off. All six settings are needed, and some without the others is an error. */
  escrow: EscrowConfig | null;
  outageMarginBlocks: number;
}>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): ServerConfig {
  const e = env.parse(source);
  const parts = {
    nodeUrl: e.NODE_URL,
    contractId: e.ESCROW_CONTRACT_ID,
    driverPath: e.ESCROW_DRIVER_PATH,
    driverSha256: e.ESCROW_DRIVER_SHA256,
    signerUrl: e.SIGNER_URL,
    signerToken: e.SIGNER_TOKEN,
  };
  const missing = Object.entries(parts).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length > 0 && missing.length < Object.keys(parts).length) {
    throw new Error(`staked play is only half configured: ${missing.join(", ")} missing`);
  }
  const allHttps = e.ALLOWED_ORIGINS.every((origin) => origin.startsWith("https://"));
  // A site that is only on https is a real one, also when nobody remembered NODE_ENV.
  const production = e.NODE_ENV === "production" || (e.NODE_ENV !== "test" && allHttps);
  if (production && !allHttps) throw new Error("ALLOWED_ORIGINS must use https in production");
  if (e.TRUST_FLY_PROXY && (e.PROXY_TRUST ?? "fly") !== "fly") throw new Error(`TRUST_FLY_PROXY=true contradicts PROXY_TRUST=${e.PROXY_TRUST}`);
  const proxyTrust = e.PROXY_TRUST ?? (e.TRUST_FLY_PROXY ? "fly" : "direct");
  // Otherwise every visitor would share the proxy's address and its limits, and nothing would say why.
  if (proxyTrust === "direct" && e.TRUSTED_PROXIES.length > 0) throw new Error("TRUSTED_PROXIES does nothing without PROXY_TRUST");
  if (e.GAS_RELAYER_ENABLED && !e.CHAIN_HELPER_BIN) throw new Error("GAS_RELAYER_ENABLED needs CHAIN_HELPER_BIN, which sends the transactions");
  return {
    production,
    host: e.HOST,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    allowedOrigins: e.ALLOWED_ORIGINS,
    serverSecret: e.SERVER_SECRET,
    proxyTrust,
    trustedProxies: e.TRUSTED_PROXIES,
    webDist: e.WEB_DIST ?? null,
    georgeAccounts: e.GEORGE_ACCOUNTS,
    publicStakedLobbyEnabled: e.PUBLIC_STAKED_LOBBY_ENABLED,
    engineUrl: e.ENGINE_URL ?? null,
    engineToken: e.ENGINE_TOKEN || null,
    chainHelper: e.CHAIN_HELPER_BIN ? { bin: e.CHAIN_HELPER_BIN, args: e.CHAIN_HELPER_ARGS } : null,
    gasRelayerEnabled: e.GAS_RELAYER_ENABLED,
    relayLimits: {
      minEntryLux: e.GAS_RELAY_MIN_ENTRY_LUX,
      matchesPerAccount: e.GAS_RELAY_MATCHES_PER_ACCOUNT,
      callsPerDay: e.GAS_RELAY_CALLS_PER_DAY,
    },
    escrow: missing.length === 0 ? (parts as EscrowConfig) : null,
    outageMarginBlocks: e.OUTAGE_MARGIN_BLOCKS,
  };
}
