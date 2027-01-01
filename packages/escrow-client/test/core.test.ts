/** Proves that `@duskchess/escrow-client/core` works for arbitrary non-chess apps without DuskChess defaults. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DuskContract } from "@dusk-network/connect";
import { describe, expect, it, vi } from "vitest";
import * as core from "#core";
import {
  createContractRegistry,
  createEscrowClient,
  deriveMatchId,
  evaluateAction,
  recoveryCommand,
  type EscrowAction,
  type EscrowClientConfig,
} from "#core";
import {
  BLACK,
  CONTRACT,
  CREATED,
  ENTRY,
  fakeNode,
  fakeWallet,
  MATCH_ID,
  rawMatch,
  rawStatus,
  record,
  SALT,
  STAKE,
  STATUS,
  TX_HASH,
  WHITE,
  clientOver,
  world,
} from "./fixtures.ts";

const ACTIVE_CONTRACT = "aa".repeat(32);
const LEGACY_CONTRACT = "bb".repeat(32);
const PIN_A = "cc".repeat(32);
const PIN_B = "dd".repeat(32);

describe("generic core subpath exports", () => {
  it("exposes generic primitives without loading the DuskChess deployment-pin module", () => {
    expect("createContractRegistry" in core).toBe(true);
    expect("createEscrowClient" in core).toBe(true);
    expect("openEscrow" in core).toBe(true);
    expect("planRecovery" in core).toBe(true);
    expect("PHASE0_CONTRACT_ID" in core).toBe(false);
    expect("PHASE0_DRIVER_SHA256" in core).toBe(false);
    expect("PHASE1_DRIVER_SHA256" in core).toBe(false);
    expect("buildRegistry" in core).toBe(false);

    // Verify the transitive module import graph starting at src/core.ts never loads #deployments.
    const srcDir = resolve(import.meta.dirname, "../src");
    const visited = new Set<string>();
    const queue = ["core"];
    while (queue.length > 0) {
      const mod = queue.pop()!;
      if (visited.has(mod)) continue;
      visited.add(mod);
      const source = readFileSync(resolve(srcDir, `${mod}.ts`), "utf8");
      for (const match of source.matchAll(/from\s+["']#([a-z0-9_-]+)["']/g)) {
        const dep = match[1]!;
        expect(dep, `src/${mod}.ts must not import #deployments`).not.toBe("deployments");
        queue.push(dep);
      }
    }
    expect(visited.has("config")).toBe(true);
    expect(visited.has("deployments")).toBe(false);
  });
});

describe("custom application contract registry", () => {
  it("builds a validated registry ordering the active contract first and keeping retired deployments", () => {
    const registry = createContractRegistry([
      {
        id: "v1-retired",
        label: "Season 1",
        contractId: LEGACY_CONTRACT.toUpperCase(),
        driverUrl: "./drivers/go_v1.wasm",
        driverSha256: PIN_B,
        supportsPaging: false,
        active: false,
      },
      {
        id: "v2-live",
        label: "Season 2",
        contractId: ACTIVE_CONTRACT.toUpperCase(),
        driverUrl: "./drivers/go_v2.wasm",
        driverSha256: PIN_A.toUpperCase(),
        supportsPaging: true,
        active: true,
      },
    ]);

    expect(registry.problems).toEqual([]);
    expect(registry.active?.id).toBe("v2-live");
    expect(registry.contracts).toEqual([
      {
        id: "v2-live",
        label: "Season 2",
        contractId: ACTIVE_CONTRACT,
        driverUrl: "./drivers/go_v2.wasm",
        driverSha256: PIN_A,
        supportsPaging: true,
        active: true,
      },
      {
        id: "v1-retired",
        label: "Season 1",
        contractId: LEGACY_CONTRACT,
        driverUrl: "./drivers/go_v1.wasm",
        driverSha256: PIN_B,
        supportsPaging: false,
        active: false,
      },
    ]);
  });

  it("rejects malformed IDs, missing pins, duplicates and multiple active contracts", () => {
    const registry = createContractRegistry([
      {
        id: "good-active",
        label: "Live",
        contractId: ACTIVE_CONTRACT,
        driverUrl: "./drivers/a.wasm",
        driverSha256: PIN_A,
        supportsPaging: true,
        active: true,
      },
      {
        id: "second-active",
        label: "Duplicate Active",
        contractId: LEGACY_CONTRACT,
        driverUrl: "./drivers/b.wasm",
        driverSha256: PIN_B,
        supportsPaging: true,
        active: true,
      },
      {
        id: "dup-contract",
        label: "Same Contract",
        contractId: ACTIVE_CONTRACT,
        driverUrl: "./drivers/c.wasm",
        driverSha256: PIN_B,
        supportsPaging: true,
        active: false,
      },
      {
        id: "bad-pin",
        label: "Bad Pin",
        contractId: "ee".repeat(32),
        driverUrl: "./drivers/d.wasm",
        driverSha256: "00".repeat(32),
        supportsPaging: true,
        active: false,
      },
      {
        id: "missing-id",
        label: "Unconfigured",
        contractId: undefined,
        driverUrl: "./drivers/e.wasm",
        driverSha256: PIN_B,
        supportsPaging: true,
        active: false,
      },
    ]);

    expect(registry.active?.id).toBe("good-active");
    expect(registry.contracts.map((c) => c.id)).toEqual(["good-active"]);
    expect(registry.problems).toEqual([
      expect.stringMatching(/Multiple active contracts/),
      expect.stringMatching(/Duplicate contract ID/),
      expect.stringMatching(/SHA-256 pin/),
      expect.stringMatching(/ID is not set/),
    ]);
  });
});

describe("custom chain, branding and gas configuration", () => {
  const goConfig: EscrowClientConfig = {
    chain: {
      chainId: "dusk:1",
      chainNumber: 1,
      networkLabel: "Dusk Mainnet",
      walletNetwork: null,
    },
    display: {
      appName: "DuskGo",
      titles: {
        claim: "Collect your DuskGo winnings",
      },
    },
    gasLimit: 50_000_000n,
    gasPrice: 2n,
    deadlineSafetyBufferBlocks: 5n,
  };

  it("enforces custom chain ID, displays custom app branding, and applies custom gas/buffer settings", async () => {
    const { wallet } = fakeWallet({ account: WHITE });
    const mainnetState = world({
      chainId: 1,
      status: rawStatus({ chain_id: 1 }),
      match: rawMatch({ state: "Expired", resolution: "Expired" }),
      balance: 200_000_000n,
    });
    const write = vi.fn(async (..._: unknown[]) => ({ hash: TX_HASH }));
    const contract = { ...clientOver(mainnetState, wallet).contract, write } as unknown as DuskContract;
    const client = createEscrowClient({
      entry: ENTRY,
      node: fakeNode(mainnetState),
      contract,
      wallet,
      config: goConfig,
    });

    // Wrong chain (testnet node when mainnet configured) is refused with the app's own name.
    const wrongChainClient = createEscrowClient({
      entry: ENTRY,
      node: fakeNode(world({ chainId: 2 })),
      contract,
      wallet,
      config: goConfig,
    });
    await expect(wrongChainClient.checkNode()).rejects.toThrow("DuskGo only works on dusk:1.");

    // Valid mainnet claim passes custom chain, gas, title override, and network label to wallet.
    expect(await client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE)).toEqual({
      kind: "sent",
      hash: TX_HASH,
    });
    expect(write.mock.calls[0]?.[2]).toMatchObject({
      privacy: "public",
      gas: { limit: 50_000_000n, price: 2n },
      chain: { chainId: "dusk:1" },
      expected: { chainId: "dusk:1", account: WHITE },
      display: {
        title: "Collect your DuskGo winnings",
        fields: [
          { label: "Match", value: MATCH_ID },
          { label: "Network", value: "Dusk Mainnet (dusk:1)" },
        ],
      },
    });

    // Un-overridden actions still pick up the custom appName rather than Dusk.Chess.
    const joinWallet = fakeWallet({ account: BLACK }).wallet;
    const createState = world({
      chainId: 1,
      status: rawStatus({ chain_id: 1 }),
      match: rawMatch(CREATED),
      height: 1_000,
      balance: 2_000_000_000n,
    });
    const joinWrite = vi.fn(async (..._: unknown[]) => ({ hash: TX_HASH }));
    const joinContract = { ...clientOver(createState, joinWallet).contract, write: joinWrite } as unknown as DuskContract;
    const joinClient = createEscrowClient({
      entry: ENTRY,
      node: fakeNode(createState),
      contract: joinContract,
      wallet: joinWallet,
      config: goConfig,
    });
    expect(await joinClient.submit({ fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, BLACK)).toEqual({
      kind: "sent",
      hash: TX_HASH,
    });
    expect(joinWrite.mock.calls[0]?.[2]).toMatchObject({
      display: { title: "Deposit your DuskGo entry" },
    });
  });

  it("supports custom deadline safety buffer and gas fee balance checks in evaluateAction", () => {
    const join: EscrowAction = { fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE };
    // join_deadline is 1_020: with safety buffer 5, height 1_015 (5 blocks left) is refused, 1_014 (6 left) is allowed.
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_015n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 5n,
      }).ok
    ).toBe(false);
    // Minimum 1-block buffer: tip 1_019 (1 block left) lands at >= 1_020 so must be refused, 1_018 allowed.
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_019n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 1n,
      }).ok
    ).toBe(false);
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_018n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 1n,
      }).ok
    ).toBe(true);
    // Direct evaluateAction callers cannot bypass validation with 0 or negative policy overrides.
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_018n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 0n,
      }).ok
    ).toBe(false);
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_018n,
        account: BLACK,
        gasLimit: 0n,
      }).ok
    ).toBe(false);
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_018n,
        account: BLACK,
        gasPrice: -1n,
      }).ok
    ).toBe(false);
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_014n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 5n,
        gasLimit: 50_000_000n,
        gasPrice: 2n,
        balanceLux: STAKE + 99_999_999n,
      }).ok
    ).toBe(false);
    expect(
      evaluateAction(join, {
        match: record(CREATED),
        status: STATUS,
        height: 1_014n,
        account: BLACK,
        deadlineSafetyBufferBlocks: 5n,
        gasLimit: 50_000_000n,
        gasPrice: 2n,
        balanceLux: STAKE + 100_000_000n,
      }).ok
    ).toBe(true);
  });

  it("supports custom domain separation in deriveMatchId and unnamed/named network profiles in recoveryCommand", async () => {
    const chessId = await deriveMatchId(CONTRACT, WHITE, SALT);
    const goId = await deriveMatchId(CONTRACT, WHITE, SALT, "DUSKGO_MATCH_V1");
    expect(goId).not.toBe(chessId);
    expect(goId).toMatch(/^[0-9a-f]{64}$/);

    // Stock rusk-wallet mainnet is the unnamed default profile (omits --network).
    expect(
      recoveryCommand({
        fnName: "claim",
        contractId: CONTRACT,
        matchId: MATCH_ID,
        address: WHITE,
        network: null,
        gasLimit: 40_000_000n,
      })
    ).toBe(
      `rusk-wallet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${MATCH_ID} --gas-limit 40000000`
    );

    // Explicit named profile (e.g. devnet) emits --network <profile>; omitted defaults to testnet.
    expect(
      recoveryCommand({
        fnName: "claim",
        contractId: CONTRACT,
        matchId: MATCH_ID,
        address: WHITE,
        network: "devnet",
        gasLimit: 40_000_000n,
      })
    ).toBe(
      `rusk-wallet --network devnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${MATCH_ID} --gas-limit 40000000`
    );

    expect(() =>
      recoveryCommand({
        fnName: "claim",
        contractId: CONTRACT,
        matchId: MATCH_ID,
        address: WHITE,
        network: "devnet; rm -rf /",
      })
    ).toThrow(/network/);
  });

  it("rejects invalid chain/gas client configs and preserves default titles for blank overrides", () => {
    expect(() => core.resolveClientConfig({ gasLimit: 0n })).toThrow(/gas limit/);
    expect(() => core.resolveClientConfig({ gasPrice: -1n })).toThrow(/gas price/);
    expect(() => core.resolveClientConfig({ deadlineSafetyBufferBlocks: 0n })).toThrow(/at least 1 block/);
    expect(() => core.resolveClientConfig({ deadlineSafetyBufferBlocks: -1n })).toThrow(/safety buffer/);
    expect(() =>
      core.resolveClientConfig({
        chain: { chainId: "dusk:256", chainNumber: 256, networkLabel: "Bad", walletNetwork: "bad" },
      })
    ).toThrow(/chain number/);
    expect(() =>
      core.resolveClientConfig({
        chain: { chainId: "dusk:1", chainNumber: 1, networkLabel: "Main", walletNetwork: "bad name" },
      })
    ).toThrow(/wallet network/);

    const resolved = core.resolveClientConfig({
      display: { appName: "DuskGo", titles: { claim: "   ", settle: "Finalize DuskGo" } },
    });
    expect(resolved.titles.claim).toBe("Claim your $DUSK from DuskGo");
    expect(resolved.titles.settle).toBe("Finalize DuskGo");
  });
});
