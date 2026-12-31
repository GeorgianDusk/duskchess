/**
 * A Dusk node at the `fetch` level, answering for several escrows with real archive bytes for each
 * one's own compiled driver.
 *
 * The byte layouts were read off the compiled drivers. If a rebuilt contract changes them, the tests
 * that use this fail loudly, and the offsets below need reading again.
 */
import { encodeDriverJson, hexToBytes, loadWasmDataDriver, type DuskDataDriver } from "@dusk-network/connect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MATCH_STATES, RESOLUTIONS, type EscrowStatus, type MatchRecord } from "#records";

export const ARTIFACTS = resolve(import.meta.dirname, "../../../contracts/chess-escrow/artifacts");

/** Read here, so a missing driver fails every test that needs it. None may skip. */
const bytesOf = (path: string): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(resolve(ARTIFACTS, path)));
export const DRIVERS = {
  phase0: bytesOf("deployed/phase0/chess_escrow_p0_driver.wasm"),
  phase1: bytesOf("chess_escrow_data_driver.wasm"),
} as const;
export type DriverName = keyof typeof DRIVERS;

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const loaded = new Map<DriverName, Promise<DuskDataDriver>>();
export const realDriver = (name: DriverName): Promise<DuskDataDriver> => {
  const driver =
    loaded.get(name) ??
    loadWasmDataDriver(DRIVERS[name], { sha256: sha256Hex(DRIVERS[name]) }).then((ready) => {
      ready.init?.();
      return ready;
    });
  loaded.set(name, driver);
  return driver;
};

const keys = new Map<string, Uint8Array>();
/** A public key's 200 archived bytes, taken from the driver's own encoder. Kept, because encoding a key is slow. */
function keyBytes(driver: DuskDataDriver, account: string): Uint8Array {
  const bytes = keys.get(account) ?? driver.encodeInputFn("matches_with_funds", encodeDriverJson(account));
  keys.set(account, bytes);
  return bytes;
}

/** `Option<MatchRecord>`: tag, hash, two keys, eight u64s, three enums. */
export function matchBytes(driver: DuskDataDriver, m: MatchRecord | null): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(512);
  if (!m) return out;
  out[0] = 1;
  out.set(hexToBytes(m.gameHash), 8);
  out.set(keyBytes(driver, m.white), 40);
  out.set(keyBytes(driver, m.black), 240);
  const view = new DataView(out.buffer);
  [m.stakeLux, m.whiteLux, m.blackLux, m.createdAt, m.joinDeadline, m.fundedAt, m.settlementDeadline, m.verificationAt].forEach(
    (value, i) => view.setBigUint64(440 + i * 8, value, true)
  );
  out[504] = MATCH_STATES.indexOf(m.state);
  out[505] = RESOLUTIONS.indexOf(m.resolution);
  out[506] = m.creatorSide === "White" ? 0 : 1;
  return out;
}

/** `EscrowStatus`. The game and the hold go in as one number. */
export function statusBytes(driver: DuskDataDriver, s: EscrowStatus): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(304);
  const view = new DataView(out.buffer);
  out.set(hexToBytes(s.contractId), 0);
  view.setBigUint64(32, s.joinWindowBlocks, true);
  view.setBigUint64(40, s.settlementWindowBlocks - s.outageMarginBlocks, true);
  view.setBigUint64(56, s.outageMarginBlocks, true);
  out.set(keyBytes(driver, s.refereePk), 64);
  [s.totalLockedLux, s.matchCount, s.maxStakeLux, s.maxTotalLockedLux].forEach((value, i) =>
    view.setBigUint64(264 + i * 8, value, true)
  );
  out[296] = s.chainId;
  out[297] = s.paused ? 1 : 0;
  return out;
}

/** `Vec<[u8; 32]>`: the items, then a relative pointer back to them and their count. */
export function idListBytes(ids: readonly string[], tail = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(ids.length * 32 + 8 + tail);
  ids.forEach((id, i) => out.set(hexToBytes(id), i * 32));
  const view = new DataView(out.buffer);
  view.setInt32(ids.length * 32, -ids.length * 32, true);
  view.setUint32(ids.length * 32 + 4, ids.length, true);
  return out;
}

/** `FundsPage`: the list, then `Option<[u8; 32]>` as a tag and the bytes, padded to four. */
export function pageBytes(ids: readonly string[], next: string | null): Uint8Array<ArrayBuffer> {
  const out = idListBytes(ids, 36);
  if (next) {
    out[ids.length * 32 + 8] = 1;
    out.set(hexToBytes(next), ids.length * 32 + 9);
  }
  return out;
}

export type FakeEscrow = {
  driver: DriverName;
  status: EscrowStatus;
  matches: Record<string, MatchRecord>;
  /** Records looked at for one page. The real contract uses 500. */
  pageSize?: number;
  /** While true, only this escrow's `get_status` fails. */
  statusDown?: boolean;
};

export type FakeChain = {
  chainId: number;
  height: number;
  /** By contract ID. */
  escrows: Record<string, FakeEscrow>;
  balance?: number;
  /** While true, contract reads fail but the node still answers everything else. */
  contractDown?: boolean;
  /** What a query for one block's transactions returns. It may throw. */
  transactions?: () => unknown[];
  /** Receipts by hash, as GraphQL gives them. A block at or below `finalized` is final. */
  receipts?: Record<string, { blockHeight: number; err: string | null; callData: { contractId: string; fnName: string; data: string } }>;
  finalized?: number;
  /** Every address requested, resolved against the app's own origin. */
  requests: URL[];
};

export const ORIGIN = "http://localhost:3000";

const holds = (m: MatchRecord, account: unknown): boolean =>
  (m.white === account && m.whiteLux > 0n) || (m.black === account && m.blackLux > 0n);

/** `matches_with_funds_page`, written like the contract: a page counts the records it looks at. */
export function fundsPage(escrow: FakeEscrow, account: unknown, after: string): { ids: string[]; next: string | null } {
  const all = Object.keys(escrow.matches).sort();
  const looked = all.filter((id) => id > after).slice(0, escrow.pageSize ?? 500);
  const last = looked.at(-1) ?? after;
  return {
    ids: looked.filter((id) => holds(escrow.matches[id]!, account)),
    next: (all.at(-1) ?? "") > last ? last : null,
  };
}

export async function chainFetch(chain: FakeChain): Promise<typeof fetch> {
  const drivers = { phase0: await realDriver("phase0"), phase1: await realDriver("phase1") };
  const json = (value: unknown): Response => new Response(JSON.stringify(value));
  const down = (): Response => new Response("Internal server error", { status: 500 });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), ORIGIN);
    chain.requests.push(url);
    const { pathname } = url;
    if (pathname.endsWith("/drivers/chess_escrow_p0_driver.wasm")) return new Response(DRIVERS.phase0);
    if (pathname.endsWith("/drivers/chess_escrow_p1_driver.wasm")) return new Response(DRIVERS.phase1);
    if (pathname === "/on/node/info") return json({ chain_id: chain.chainId, version: "1.7.5", vm_config: { features: {} } });
    if (pathname === "/on/graphql/query") {
      const asked = [...String(init?.body).matchAll(/t([0-9a-f]{64}): tx\(/g)].map((match) => match[1]!);
      if (asked.length) {
        const receipt = (hash: string): unknown => {
          const found = chain.receipts?.[hash];
          return found
            ? { id: hash, blockHeight: found.blockHeight, blockTimestamp: 1, err: found.err, gasSpent: 1_840_000, tx: { callData: found.callData, memo: null, txType: "Moonlight" } }
            : null;
        };
        return json({
          ...Object.fromEntries(asked.map((hash) => [`t${hash}`, receipt(hash)])),
          pair: { json: { last_block: [chain.height, "00"], last_finalized_block: [chain.finalized ?? chain.height - 1, "00"] } },
        });
      }
      const transactions = /block\(height: \d/.test(String(init?.body)) ? (chain.transactions?.() ?? []) : [];
      return json({ block: { header: { hash: "00", height: chain.height, timestamp: 1 }, transactions } });
    }
    if (pathname.startsWith("/on/account:")) return json({ balance: chain.balance ?? 5_000_000_000, nonce: 1 });
    const [, id = "", fnName = ""] = /^\/on\/contracts:([0-9a-f]{64})\/(\w+)$/.exec(pathname) ?? [];
    const escrow = chain.escrows[id];
    if (!escrow || (chain.contractDown && fnName !== "get_status")) return down();
    const driver = drivers[escrow.driver];
    const body = new Uint8Array(init?.body as Uint8Array<ArrayBuffer>);
    switch (fnName) {
      case "get_status":
        if (escrow.statusDown) return down();
        return new Response(statusBytes(driver, escrow.status));
      case "get_match":
        return new Response(matchBytes(driver, escrow.matches[Buffer.from(body).toString("hex")] ?? null));
      case "matches_with_funds": {
        const account = driver.decodeInputFn(fnName, body);
        const held = Object.keys(escrow.matches).sort().filter((each) => holds(escrow.matches[each]!, account));
        return new Response(idListBytes(held.slice(0, 500)));
      }
      case "matches_with_funds_page": {
        // Like the real Phase 0 contract, an old one doesn't have this function at all.
        if (escrow.driver === "phase0") return down();
        const [account, after] = driver.decodeInputFn(fnName, body) as [unknown, number[]];
        const { ids, next } = fundsPage(escrow, account, Buffer.from(after).toString("hex"));
        return new Response(pageBytes(ids, next));
      }
      default:
        return down();
    }
  }) as typeof fetch;
}
