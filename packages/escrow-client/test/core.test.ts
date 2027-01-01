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
  openEscrow,
  recoveryCommand,
  type ContractEntrySpec,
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
  it("exposes generic primitives without loading the DuskChess deployment pins or branding", () => {
    expect("createContractRegistry" in core).toBe(true);
    expect("createEscrowClient" in core).toBe(true);
    expect("openEscrow" in core).toBe(true);
    expect("planRecovery" in core).toBe(true);
    expect("PHASE0_CONTRACT_ID" in core).toBe(false);
    expect("PHASE0_DRIVER_SHA256" in core).toBe(false);
    expect("PHASE1_DRIVER_SHA256" in core).toBe(false);
    expect("buildRegistry" in core).toBe(false);
    expect("DUSKCHESS_CLIENT_CONFIG" in core).toBe(false);

    // Verify the transitive module import graph starting at src/core.ts never loads #deployments or #preset.
    const srcDir = resolve(import.meta.dirname, "../src");
    const visited = new Set<string>();
    const queue = ["core"];
    while (queue.length > 0) {
      const mod = queue.pop()!;
      if (visited.has(mod)) continue;
      visited.add(mod);
      const source = readFileSync(resolve(srcDir, `${mod}.ts`), "utf8");
      // The brand is written down in the preset, and in no code that the core can reach.
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
      expect(code.includes("Dusk.Chess"), `src/${mod}.ts must not name Dusk.Chess`).toBe(false);
      for (const match of source.matchAll(/from\s+["']#([a-z0-9_-]+)["']/g)) {
        const dep = match[1]!;
        expect(["deployments", "preset"], `src/${mod}.ts must not import #${dep}`).not.toContain(dep);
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

  it("rejects malformed IDs, missing pins and duplicates", () => {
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
      expect.stringMatching(/Duplicate contract ID/),
      expect.stringMatching(/SHA-256 pin/),
      expect.stringMatching(/ID is not set/),
    ]);
  });

  const spec = (id: string, contractId: string, active: boolean): ContractEntrySpec => ({
    id, label: `Season ${id}`, contractId, driverUrl: `./drivers/${id}.wasm`, driverSha256: PIN_A, supportsPaging: true, active,
  });

  it("keeps every contract listed for recovery when two are active, and lets none take new matches", () => {
    const registry = createContractRegistry([
      spec("a", ACTIVE_CONTRACT, true),
      spec("old", LEGACY_CONTRACT, false),
      spec("b", "ee".repeat(32), true),
    ]);
    expect(registry.contracts.map((c) => c.contractId)).toEqual([ACTIVE_CONTRACT, LEGACY_CONTRACT, "ee".repeat(32)]);
    expect(registry.active).toBeNull();
    expect(registry.contracts.some((c) => c.active)).toBe(false);
    expect(registry.problems).toEqual([
      'Multiple active contracts configured ("a", "b"). New matches stay off until exactly one is active.',
    ]);
    expect(Object.isFrozen(registry.contracts) && registry.contracts.every((c) => Object.isFrozen(c))).toBe(true);
  });

  it("isn't confused by a broken entry that also claims to be active", () => {
    const registry = createContractRegistry([spec("broken", "nope", true), spec("b", ACTIVE_CONTRACT, true)]);
    expect(registry.active?.id).toBe("b");
    expect(registry.problems).toEqual([expect.stringMatching(/"broken" ID must be exactly 64 hex/)]);
  });

  it("keeps distinct deployments for recovery and disarms active when two active entries reuse an id", () => {
    const registry = createContractRegistry([
      spec("live", ACTIVE_CONTRACT, true),
      spec("live", LEGACY_CONTRACT, true),
    ]);
    expect(registry.active).toBeNull();
    expect(registry.contracts.map((c) => c.contractId)).toEqual([ACTIVE_CONTRACT, LEGACY_CONTRACT]);
    expect(new Set(registry.contracts.map((c) => c.id)).size).toBe(2);
    expect(registry.contracts.some((c) => c.active)).toBe(false);
    expect(registry.problems).toEqual([
      'Duplicate contract entry id "live".',
      expect.stringMatching(/^Multiple active contracts configured/),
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
    const display = { appName: "DuskGo" };
    expect(() => core.resolveClientConfig({ display, gasLimit: 0n })).toThrow(/gas limit/);
    expect(() => core.resolveClientConfig({ display, gasPrice: -1n })).toThrow(/gas price/);
    expect(() => core.resolveClientConfig({ display, deadlineSafetyBufferBlocks: 0n })).toThrow(/at least 1 block/);
    expect(() => core.resolveClientConfig({ display, deadlineSafetyBufferBlocks: -1n })).toThrow(/safety buffer/);
    expect(() =>
      core.resolveClientConfig({
        display,
        chain: { chainId: "dusk:256", chainNumber: 256, networkLabel: "Bad", walletNetwork: "bad" },
      })
    ).toThrow(/chain number/);
    expect(() =>
      core.resolveClientConfig({
        display,
        chain: { chainId: "dusk:1", chainNumber: 1, networkLabel: "Main", walletNetwork: "bad name" },
      })
    ).toThrow(/wallet network/);

    const resolved = core.resolveClientConfig({
      display: { appName: "DuskGo", titles: { claim: "   ", settle: "Finalize DuskGo" } },
    });
    expect(resolved.titles.claim).toBe("Claim your $DUSK from DuskGo");
    expect(resolved.titles.settle).toBe("Finalize DuskGo");
  });

  it("never guesses an app name", () => {
    const { wallet } = fakeWallet();
    const state = world();
    const parts = { entry: ENTRY, node: fakeNode(state), contract: clientOver(state, wallet).contract, wallet };
    for (const config of [undefined, {}, { display: {} }, { display: { appName: "" } }, { display: { appName: "  " } }] as unknown[] as EscrowClientConfig[]) {
      expect(() => core.resolveClientConfig(config)).toThrow("The app name must not be empty.");
      expect(() => createEscrowClient({ ...parts, config })).toThrow(/app name/);
      expect(() => openEscrow({ entry: ENTRY, nodeUrl: "https://node.example", wallet, config })).toThrow(/app name/);
    }
    for (const title of Object.values(core.resolveClientConfig({ display: { appName: " DuskGo " } }).titles)) {
      expect(title).toContain("DuskGo");
      expect(title).not.toContain("Dusk.Chess");
    }
  });

  it("requires canonical dusk:<chainNumber> chain IDs matching the chain number", () => {
    const resolve = (chainId: string, chainNumber: number) =>
      core.resolveClientConfig({ display: { appName: "DuskGo" }, chain: { chainId, chainNumber, networkLabel: "Net", walletNetwork: null } }).chain;
    for (const [chainId, chainNumber] of [["dusk:1", 1], ["dusk:2", 2], [" dusk:2 ", 2], ["dusk:0", 0], ["dusk:255", 255]] as const) {
      expect(resolve(chainId, chainNumber)).toMatchObject({ chainId: chainId.trim(), chainNumber });
    }
    for (const [chainId, chainNumber] of [["dusk:1", 2], ["dusk:2", 1], ["dusk:12", 2], ["dusk:02", 2], ["DUSK:2", 2], ["local", 7], ["testnet", 2]] as const) {
      expect(() => resolve(chainId, chainNumber), `${chainId} with ${chainNumber}`).toThrow(/must be "dusk:/);
    }
  });

  it("writes the recovery command for the client's own network and gas limit", () => {
    const { wallet } = fakeWallet();
    const state = world();
    const { contract } = clientOver(state, wallet);
    const configOf = (config: EscrowClientConfig) => createEscrowClient({ entry: ENTRY, node: fakeNode(state), contract, wallet, config }).config;
    const claim = { fnName: "claim" as const, contractId: CONTRACT, matchId: MATCH_ID, address: WHITE };
    const line = (network: string, gasLimit: number) =>
      `rusk-wallet${network} contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${MATCH_ID} --gas-limit ${gasLimit}`;

    const mainnet = configOf(goConfig);
    const devnet = configOf({ display: { appName: "DuskGo" }, chain: { chainId: "dusk:3", chainNumber: 3, networkLabel: "Dusk Devnet", walletNetwork: " devnet " } });
    expect(recoveryCommand({ ...claim, config: mainnet })).toBe(line("", 50_000_000));
    expect(recoveryCommand({ ...claim, config: devnet })).toBe(line(" --network devnet", 30_000_000));
    // A single override wins, and null is one.
    expect(recoveryCommand({ ...claim, config: mainnet, network: "testnet", gasLimit: 40_000_000n })).toBe(line(" --network testnet", 40_000_000));
    expect(recoveryCommand({ ...claim, config: devnet, network: null })).toBe(line("", 30_000_000));
    // A config that skipped `resolveClientConfig` still can't add to the command.
    expect(() => recoveryCommand({ ...claim, config: { ...devnet, chain: { ...devnet.chain, walletNetwork: "devnet; rm -rf /" } } })).toThrow(/network/);
  });
});

describe("a button and submit under the same custom limits", () => {
  const limits = { gasLimit: 50_000_000n, gasPrice: 2n, deadlineSafetyBufferBlocks: 5n };
  const join: EscrowAction = { fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE };

  /** What a button would say with the client's own config, next to what `submit` then does. */
  const both = async (height: number, balance: bigint, config: Partial<EscrowClientConfig> = limits) => {
    const { wallet, sent } = fakeWallet({ account: BLACK });
    const state = world({ match: rawMatch(CREATED), height, balance });
    const client = createEscrowClient({
      entry: ENTRY, node: fakeNode(state), contract: clientOver(state, wallet).contract, wallet,
      config: { display: { appName: "DuskGo" }, ...config },
    });
    const context = { match: record(CREATED), status: STATUS, height: BigInt(height), account: BLACK, balanceLux: balance };
    const button = evaluateAction(join, { ...context, config: client.config });
    const result = await client.submit(join, BLACK);
    return { button, result, sent, packageDefaults: evaluateAction(join, context) };
  };

  it.each([
    ["inside the custom deadline buffer", 1_015, 10n * STAKE, /closes in 5 blocks/],
    ["without enough for the custom network fee", 1_010, STAKE + 99_999_999n, /including the network fee/],
  ])("refuses both %s, where the package defaults would have allowed the button", async (_, height, balance, why) => {
    const { button, result, sent, packageDefaults } = await both(height, balance);
    expect(packageDefaults).toEqual({ ok: true });
    expect(button).toEqual({ ok: false, reason: expect.stringMatching(why) });
    expect(result).toEqual({ kind: "not_sent", reason: "preflight", message: button.ok ? "" : button.reason });
    expect(sent).toHaveLength(0);
  });

  it("allows both at the exact custom limits, and under looser ones than the defaults", async () => {
    for (const [height, balance, config] of [
      [1_014, STAKE + 100_000_000n, limits],
      [1_018, STAKE + 10_000_000n, { gasLimit: 10_000_000n, deadlineSafetyBufferBlocks: 1n }],
    ] as const) {
      const { button, result } = await both(height, balance, config);
      expect(button).toEqual({ ok: true });
      expect(result).toEqual({ kind: "sent", hash: TX_HASH });
    }
  });

  it("lets one override win over the config, and still validates both", () => {
    const context = { match: record(CREATED), status: STATUS, height: 1_015n, account: BLACK };
    const config = core.resolveClientConfig({ display: { appName: "DuskGo" }, ...limits });
    expect(evaluateAction(join, { ...context, config }).ok).toBe(false);
    expect(evaluateAction(join, { ...context, config, deadlineSafetyBufferBlocks: 4n }).ok).toBe(true);
    expect(evaluateAction(join, { ...context, height: 1_000n, config: { ...config, gasLimit: 0n } })).toEqual({
      ok: false, reason: "The gas limit must be more than zero.",
    });
  });
});
