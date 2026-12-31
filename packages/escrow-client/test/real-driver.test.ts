/**
 * Both compiled data drivers. Nothing here may skip: a missing or different file is a failure, because
 * the app would then ship a driver that nobody checked.
 */
import { bytesToHex, encodeDriverJson } from "@dusk-network/connect";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { argsOf, evaluateAction, type EscrowAction } from "#actions";
import { PHASE0_CONTRACT_ID, PHASE0_DRIVER_SHA256, PHASE1_DRIVER_SHA256 } from "#deployments";
import { openEscrow } from "#escrow";
import { decodeStatus } from "#records";
import { ARTIFACTS, chainFetch, DRIVERS, pageBytes, realDriver, sha256Hex, statusBytes, type DriverName, type FakeChain } from "./chain.ts";
import {
  BLACK,
  CONTRACT,
  CREATED,
  ENTRY,
  fakeWallet,
  GAME_HASH,
  MATCH_ID,
  OLD_ENTRY,
  record,
  SALT,
  SIGNATURE,
  STAKE,
  STATUS,
  WHITE,
} from "./fixtures.ts";

const manifest = <T>(path: string): T => JSON.parse(readFileSync(resolve(ARTIFACTS, path), "utf8")) as T;
const BOTH: DriverName[] = ["phase0", "phase1"];

describe("the pins in the registry", () => {
  it("match the Phase 0 deployment record", () => {
    const deployed = manifest<{ contract_id: string; driver_sha256: string; supports_paging: boolean; network: string }>(
      "deployed/phase0/manifest.json"
    );
    expect(deployed).toMatchObject({ contract_id: PHASE0_CONTRACT_ID, driver_sha256: PHASE0_DRIVER_SHA256, supports_paging: false, network: "dusk:2" });
    expect(sha256Hex(DRIVERS.phase0)).toBe(PHASE0_DRIVER_SHA256);
  });

  it("match the current contract build", () => {
    const built = manifest<Record<string, { sha256: string; bytes: number }>>("manifest.json")["chess_escrow_data_driver.wasm"];
    expect(built).toEqual({ sha256: PHASE1_DRIVER_SHA256, bytes: DRIVERS.phase1.length });
    expect(sha256Hex(DRIVERS.phase1)).toBe(PHASE1_DRIVER_SHA256);
  });
});

describe.each(BOTH)("the compiled %s driver", (name) => {
  const encode = async (action: EscrowAction) => {
    const driver = await realDriver(name);
    const bytes = driver.encodeInputFn(action.fn, encodeDriverJson(argsOf(action)));
    return { hex: bytesToHex(bytes), back: driver.decodeInputFn(action.fn, bytes) };
  };

  it.each(["join_match", "cancel_match", "expire", "claim"] as const)("takes exactly the 32 raw bytes of the ID for %s", async (fn) => {
    const action: EscrowAction = fn === "join_match" ? { fn, matchId: MATCH_ID, stakeLux: STAKE } : { fn, matchId: MATCH_ID };
    expect((await encode(action)).hex).toBe(MATCH_ID);
  });

  it("round-trips every structured call", async () => {
    const bytes = (hex: string): number[] => [...Buffer.from(hex, "hex")];
    const create = await encode({ fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "Black", stakeLux: STAKE });
    expect(create.back).toEqual({ salt: bytes(SALT), opponent: BLACK, creator_side: "Black", stake_lux: 1_000_000_000 });
    const settle = await encode({ fn: "settle", matchId: MATCH_ID, outcome: "Void", gameHash: GAME_HASH, signature: SIGNATURE });
    expect(settle.back).toEqual({ match_id: bytes(MATCH_ID), outcome: "Void", game_hash: bytes(GAME_HASH), signature: SIGNATURE });
    const verify = await encode({ fn: "begin_verification", matchId: MATCH_ID, gameHash: GAME_HASH, signature: SIGNATURE });
    expect(verify.back).toEqual({ match_id: bytes(MATCH_ID), game_hash: bytes(GAME_HASH), signature: SIGNATURE });
    const claimFor = await encode({ fn: "claim_for", matchId: MATCH_ID, player: BLACK });
    expect(claimFor.back).toEqual([bytes(MATCH_ID), BLACK]);
    expect(claimFor.hex.startsWith(MATCH_ID)).toBe(true);
    // `recoveryCommand` refuses any other length.
    expect(claimFor.hex).toHaveLength(2 * (32 + 200));
    expect((await encode({ fn: "set_paused", paused: true })).back).toBe(true);
  });

  it("keeps 2^53 + 1 exact through the driver", async () => {
    const driver = await realDriver(name);
    const args = { salt: Array(32).fill(1), opponent: BLACK, creator_side: "White", stake_lux: 9_007_199_254_740_993n };
    const back = driver.decodeInputFn("create_match", driver.encodeInputFn("create_match", encodeDriverJson(args)));
    expect(back).toMatchObject({ stake_lux: "9007199254740993" });
  });

  it("rejects a raw Uint8Array, which is why bytes32 exists", async () => {
    const driver = await realDriver(name);
    expect(() => driver.encodeInputFn("claim", encodeDriverJson(new Uint8Array(32)))).toThrow();
  });

  it("reads status, matches and the held list through the pinned loader", async () => {
    const created = record({ ...CREATED, stake_lux: "9007199254740993" });
    const status = name === "phase1" ? STATUS : { ...STATUS, maxTotalLockedLux: 20_000_000_000n };
    const chain: FakeChain = {
      chainId: 2,
      height: 1_000,
      escrows: {
        [CONTRACT]: {
          driver: name,
          status,
          matches: { [MATCH_ID]: created, [GAME_HASH]: record({ state: "Drawn", resolution: "Draw", white_lux: 0 }) },
        },
      },
      requests: [],
    };
    const client = openEscrow({
      entry: { ...(name === "phase1" ? ENTRY : OLD_ENTRY), driverSha256: sha256Hex(DRIVERS[name]) },
      nodeUrl: "https://node.example",
      wallet: fakeWallet().wallet,
      fetch: await chainFetch(chain),
    });
    expect(await client.readStatus()).toEqual(status);
    expect(await client.readMatch(MATCH_ID)).toEqual(created);
    expect(await client.readMatch(GAME_HASH)).toMatchObject({ state: "Drawn", resolution: "Draw", whiteLux: 0n });
    expect(await client.readMatch(CONTRACT)).toBeNull();
    expect((await client.matchesWithFunds(WHITE)).ids).toEqual([MATCH_ID]);
    expect((await client.matchesWithFunds(BLACK)).ids).toEqual([GAME_HASH]);
  });
});

describe("the paged read", () => {
  it("exists only in the Phase 1 driver", async () => {
    const args = encodeDriverJson([WHITE, Array(32).fill(0)]);
    const [old, current] = [await realDriver("phase0"), await realDriver("phase1")];
    expect(() => old.encodeInputFn("matches_with_funds_page", args)).toThrow(/unknown fn/);
    expect(current.decodeInputFn("matches_with_funds_page", current.encodeInputFn("matches_with_funds_page", args))).toEqual([
      WHITE,
      Array(32).fill(0),
    ]);
  });

  it("decodes a page, an empty page that goes on, and the end", async () => {
    const driver = await realDriver("phase1");
    const read = (ids: string[], next: string | null) => driver.decodeOutputFn("matches_with_funds_page", pageBytes(ids, next));
    const bytes = (hex: string): number[] => [...Buffer.from(hex, "hex")];
    expect(read([MATCH_ID, GAME_HASH], SALT)).toEqual({ ids: [bytes(MATCH_ID), bytes(GAME_HASH)], next: bytes(SALT) });
    expect(read([], SALT)).toEqual({ ids: [], next: bytes(SALT) });
    expect(read([MATCH_ID], null)).toEqual({ ids: [bytes(MATCH_ID)], next: null });
  });
});

describe("the caps come from get_status()", () => {
  it("round-trips uncapped Phase 1 status and large entries through the compiled driver", async () => {
    const driver = await realDriver("phase1");
    const uncapped = { ...STATUS, maxStakeLux: 0n, maxTotalLockedLux: 0n, totalLockedLux: 0n };
    const status = decodeStatus(driver.decodeOutputFn("get_status", statusBytes(driver, uncapped)));
    expect(status).toEqual(uncapped);
    const context = { match: null, status, height: 1_000n, account: WHITE };
    const create = (stakeLux: bigint) =>
      ({ fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux } as const);
    for (const stake of [500n * STAKE, 1_000n * STAKE, (1n << 63n) - 1n]) {
      const action = create(stake);
      expect(evaluateAction(action, context).ok).toBe(true);
      const bytes = driver.encodeInputFn(action.fn, encodeDriverJson(argsOf(action)));
      const decoded = driver.decodeInputFn(action.fn, bytes) as { stake_lux: number | string };
      expect(BigInt(decoded.stake_lux)).toBe(stake);
    }
    for (const stake of [0n, 1n << 63n]) expect(evaluateAction(create(stake), context).ok).toBe(false);
  });

  it("lets a stake through at 98 of 100 DUSK, and names the live cap when it doesn't fit", async () => {
    const join: EscrowAction = { fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE };
    const at = (totalLockedLux: bigint, maxTotalLockedLux = STATUS.maxTotalLockedLux) =>
      evaluateAction(join, { match: record(CREATED), status: { ...STATUS, totalLockedLux, maxTotalLockedLux }, height: 1_000n, account: BLACK });
    expect(at(98_000_000_000n).ok).toBe(true);
    expect(at(99_000_000_000n).ok).toBe(true);
    expect(at(99_000_000_001n)).toMatchObject({ ok: false, reason: expect.stringContaining("100 DUSK cap") });
    expect(at(20_000_000_000n, 20_000_000_000n)).toMatchObject({ ok: false, reason: expect.stringContaining("of its 20 DUSK cap") });
  });

  it("takes the largest stake from the contract too", () => {
    const create = (stakeLux: bigint, maxStakeLux: bigint) =>
      evaluateAction(
        { fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux },
        { match: null, status: { ...STATUS, maxStakeLux }, height: 1_000n, account: WHITE }
      );
    expect(create(2_000_000_000n, 2_000_000_000n).ok).toBe(true);
    expect(create(2_000_000_001n, 2_000_000_000n)).toMatchObject({ ok: false, reason: "The stake can be at most 2 DUSK." });
    expect(create(5_000_000_000n, 5_000_000_000n).ok).toBe(true);
  });

  it("has no cap written into the package", () => {
    for (const file of ["actions", "deployments", "escrow", "records", "recovery", "values"]) {
      const source = readFileSync(resolve(import.meta.dirname, `../src/${file}.ts`), "utf8");
      expect(source, file).not.toMatch(/\b(?:20|100) DUSK|20_000_000_000|100_000_000_000|2_000_000_000/);
    }
  });
});
