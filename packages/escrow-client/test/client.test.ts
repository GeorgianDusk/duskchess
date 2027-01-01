/** Threat model A13: driver integrity, exact quantities, a fixed wallet context, and one honest outcome. */
import { createDriverCache, encodeDriverJson, loadWasmDataDriver, type DuskContract } from "@dusk-network/connect";
import { parseJsonExact, type NodeTransaction } from "@dusk-network/dusk-node";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { argsOf, canonicalAction, effectVisible, evaluateAction, mayBeLostRace, panicCode, type EscrowAction } from "#actions";
import {
  buildRegistry,
  DEADLINE_SAFETY_BUFFER_BLOCKS,
  DEFAULT_GAS_LIMIT,
  DEFAULT_GAS_PRICE,
  PHASE0_CONTRACT_ID,
  PHASE0_DRIVER_SHA256,
  PHASE1_DRIVER_SHA256,
  type ContractEntry,
} from "#deployments";
import { createEscrowClient, deriveMatchId, openEscrow } from "#escrow";
import { isLocked, recheckAction, runAction, type TxState } from "#runner";
import { bytes32, parseAccount, parseSignature, toU64, validateStakeLux } from "#values";
import {
  BLACK,
  clientOver,
  CONTRACT,
  CREATED,
  ENTRY,
  fakeNode,
  fakeWallet,
  GAME_HASH,
  GOLDEN_MATCH_ID,
  joinTx,
  jsonArgs,
  MATCH_ID,
  OUTSIDER,
  rawMatch,
  rawStatus,
  record,
  SALT,
  SIGNATURE,
  STAKE,
  STATUS,
  textOfHex,
  TX_HASH,
  txFor,
  WHITE,
  world,
  type World,
} from "./fixtures.ts";

const PIN = "ab".repeat(32);

describe("the contract registry", () => {
  const registry = (phase1ContractId?: string) => buildRegistry({ driverBase: "./drivers/", phase1ContractId });

  it("lists the active Phase 1 contract and the old Phase 0 one, each with its own driver", () => {
    const { contracts, active, problems } = registry(CONTRACT.toUpperCase());
    expect(contracts).toEqual([
      {
        id: "phase1",
        label: "Current matches",
        contractId: CONTRACT,
        driverUrl: "./drivers/chess_escrow_p1_driver.wasm",
        driverSha256: PHASE1_DRIVER_SHA256,
        supportsPaging: true,
        active: true,
      },
      {
        id: "phase0",
        label: "Older matches",
        contractId: "6f25c02399c6b9b5ed327755db3e8b9cece53233a4e2ce5ffc12ee68724edd7f",
        driverUrl: "./drivers/chess_escrow_p0_driver.wasm",
        driverSha256: PHASE0_DRIVER_SHA256,
        supportsPaging: false,
        active: false,
      },
    ]);
    expect(active).toBe(contracts[0]);
    expect(problems).toEqual([]);
  });

  it.each([
    ["missing", undefined, /not set/],
    ["empty", "", /not set/],
    ["too short", "ab".repeat(31), /64 hex/],
    ["too long", "ab".repeat(33), /64 hex/],
    ["not hex", "zz".repeat(32), /64 hex/],
    ["prefixed", `0x${"ab".repeat(31)}`, /64 hex/],
    ["padded with a space", ` ${"ab".repeat(32)}`, /64 hex/],
    ["an all-zero placeholder", "00".repeat(32), /64 hex/],
    ["the Phase 0 contract, which needs another driver", PHASE0_CONTRACT_ID, /is the Phase 0 contract/],
  ])("has no active contract when the Phase 1 ID is %s, and still lists Phase 0", (_, value, why) => {
    const { contracts, active, problems } = registry(value);
    expect(active).toBeNull();
    expect(contracts.map((c) => c.id)).toEqual(["phase0"]);
    expect(problems).toEqual([expect.stringMatching(why)]);
  });
});

describe("the driver pin", () => {
  it.each([undefined, "", "abc", "00".repeat(32)])("never fetches a driver when handed the pin %j directly", (driverSha256) => {
    const fetch = vi.fn();
    const entry = { ...ENTRY, driverSha256 } as ContractEntry;
    expect(() => openEscrow({ entry, nodeUrl: "https://node.example", wallet: fakeWallet().wallet, fetch })).toThrow(
      /pin/
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects driver bytes that don't match the pin, before reading the contract", async () => {
    const paths: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      paths.push(url);
      return url.endsWith("/on/node/info")
        ? new Response(JSON.stringify({ chain_id: 2, version: "1.7.5" }))
        : new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    }) as typeof globalThis.fetch;
    const client = openEscrow({
      entry: { ...ENTRY, driverSha256: PIN },
      nodeUrl: "https://node.example",
      wallet: fakeWallet().wallet,
      fetch,
    });
    await expect(client.readStatus()).rejects.toThrow(/SHA-256 mismatch/);
    expect(paths.some((path) => path.includes("/on/contracts:"))).toBe(false);
  });

  it("gets past the hash check only for the exact bytes that were pinned", async () => {
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // The empty module matches its pin, then fails for having no driver exports.
    await expect(loadWasmDataDriver(bytes, { sha256 })).rejects.toThrow(/missing required exports/);
    await expect(loadWasmDataDriver(Uint8Array.from([...bytes, 0]), { sha256 })).rejects.toThrow(/SHA-256 mismatch/);
    await expect(createDriverCache().get("/x", { sha256: "abc" })).rejects.toThrow(/64 hex/);
  });
});

describe("exact quantities", () => {
  const BIG = 9_007_199_254_740_993n; // 2^53 + 1

  it("carries 2^53 + 1 both ways without rounding", () => {
    expect(encodeDriverJson({ stake_lux: BIG })).toBe('{"stake_lux":9007199254740993}');
    const back = parseJsonExact('{"stake_lux":9007199254740993}') as { stake_lux: unknown };
    expect(toU64(back.stake_lux)).toBe(BIG);
    expect(record({ stake_lux: "9007199254740993" }).stakeLux).toBe(BIG);
  });

  it("refuses the rounded number JavaScript would give instead", () => {
    expect(() => toU64(Number(BIG))).toThrow(/exact integer/);
    expect(() => record({ stake_lux: Number(BIG) })).toThrow(/exact integer/);
  });

  it.each([[-1], [-1n], [1.5], [NaN], [Infinity], ["1.0"], ["-1"], ["01"], ["1e9"], [""], [" 1"], [null], [undefined], [1n << 64n]])(
    "refuses %s as a u64",
    (value) => {
      expect(() => toU64(value)).toThrow();
    }
  );

  it("accepts the whole u64 range", () => {
    expect(toU64("18446744073709551615")).toBe((1n << 64n) - 1n);
    expect(toU64(0)).toBe(0n);
  });

  it("explains how to correct an invalid wallet address", () => {
    expect(() => parseAccount("nobody")).toThrow("That isn't a public Dusk address. Copy it from your wallet and try again.");
  });

  it.each([[0], [0n], [-1n], [1.5], ["1.5"], [2 ** 53]])("refuses an entry of %s LUX", (value) => {
    expect(() => validateStakeLux(value)).toThrow();
  });

  it("accepts any exact stake above zero, since only the contract knows the limit", () => {
    expect(validateStakeLux(1n)).toBe(1n);
    expect(validateStakeLux("9007199254740993")).toBe(BIG);
  });

  it("keeps the gas and the safety margin from the spec", () => {
    expect([DEFAULT_GAS_LIMIT, DEFAULT_GAS_PRICE, DEADLINE_SAFETY_BUFFER_BLOCKS]).toEqual([30_000_000n, 1n, 3n]);
  });
});

describe("driver arguments", () => {
  const isByteArray = (value: unknown): boolean => Array.isArray(value) && value.length === 32 && !ArrayBuffer.isView(value);

  it("shows why a raw Uint8Array can't be used, and that bytes32 avoids it", () => {
    expect(encodeDriverJson(new Uint8Array([1, 2]))).toBe('{"0":1,"1":2}');
    expect(isByteArray(bytes32(MATCH_ID))).toBe(true);
    expect(encodeDriverJson(bytes32(MATCH_ID))).toBe(`[${Array(32).fill(17).join(",")}]`);
  });

  it("sends every [u8; 32] as a plain array", () => {
    const create = argsOf({ fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux: STAKE });
    expect(isByteArray((create as { salt: unknown }).salt)).toBe(true);
    for (const fn of ["cancel_match", "expire", "claim"] as const) expect(isByteArray(argsOf({ fn, matchId: MATCH_ID }))).toBe(true);
    const settle = argsOf({ fn: "settle", matchId: MATCH_ID, outcome: "Draw", gameHash: GAME_HASH, signature: SIGNATURE });
    const { match_id, game_hash } = settle as { match_id: unknown; game_hash: unknown };
    expect([match_id, game_hash].every(isByteArray)).toBe(true);
    const claimFor = argsOf({ fn: "claim_for", matchId: MATCH_ID, player: BLACK }) as unknown[];
    expect(isByteArray(claimFor[0])).toBe(true);
    expect(claimFor[1]).toBe(BLACK);
  });

  it("checks the shape of a referee signature", () => {
    expect(parseSignature(` ${SIGNATURE}\n`)).toBe(SIGNATURE);
    for (const bad of ["", SIGNATURE.slice(0, -3), `${SIGNATURE}1`, `0${SIGNATURE.slice(1)}`, WHITE, GAME_HASH]) {
      expect(() => parseSignature(bad), bad).toThrow(/48 bytes/);
    }
  });

  it("derives the golden match ID", async () => {
    expect(await deriveMatchId(CONTRACT, WHITE, SALT)).toBe(GOLDEN_MATCH_ID);
    expect(await deriveMatchId(CONTRACT, BLACK, SALT)).not.toBe(GOLDEN_MATCH_ID);
  });
});

describe("what may be sent, by state and height", () => {
  const ok = (action: EscrowAction, height: bigint, match: Record<string, unknown>, account: string, status = STATUS): boolean =>
    evaluateAction(action, { match: record(match), status, height, account }).ok;
  const join: EscrowAction = { fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE };
  const settle: EscrowAction = { fn: "settle", matchId: MATCH_ID, outcome: "WhiteWin", gameHash: GAME_HASH, signature: SIGNATURE };
  const verify: EscrowAction = { fn: "begin_verification", matchId: MATCH_ID, gameHash: GAME_HASH, signature: SIGNATURE };
  const expire: EscrowAction = { fn: "expire", matchId: MATCH_ID };

  // join_deadline is 1,020 and settlement_deadline is 1,060.
  it.each([
    [4n, true],
    [3n, false],
    [2n, false],
    [1n, false],
    [0n, false],
    [-1n, false],
  ])("with %s blocks left, time-limited actions are offered: %s", (left, offered) => {
    expect(ok(join, 1_020n - left, CREATED, BLACK)).toBe(offered);
    expect(ok(settle, 1_060n - left, {}, OUTSIDER)).toBe(offered);
    expect(ok(verify, 1_060n - left, {}, OUTSIDER)).toBe(offered);
  });

  it("offers expiry exactly from the deadline, to anyone", () => {
    for (const [match, deadline] of [[CREATED, 1_020n], [{}, 1_060n], [{ state: "Verification" }, 1_060n]] as const) {
      expect(ok(expire, deadline - 1n, match, OUTSIDER)).toBe(false);
      expect(ok(expire, deadline, match, OUTSIDER)).toBe(true);
      expect(ok(expire, deadline + 1n, match, OUTSIDER)).toBe(true);
    }
  });

  it("lets only the named opponent join, at the stake they were shown", () => {
    expect(ok(join, 1_000n, CREATED, WHITE)).toBe(false);
    expect(ok(join, 1_000n, CREATED, OUTSIDER)).toBe(false);
    expect(ok({ ...join, stakeLux: STAKE + 1n }, 1_000n, CREATED, BLACK)).toBe(false);
  });

  it("while paused, blocks new funding and nothing else", () => {
    const paused = { ...STATUS, paused: true };
    expect(ok(join, 1_000n, CREATED, BLACK, paused)).toBe(false);
    expect(ok({ fn: "cancel_match", matchId: MATCH_ID }, 1_000n, CREATED, WHITE, paused)).toBe(true);
    expect(ok(settle, 1_010n, {}, OUTSIDER, paused)).toBe(true);
    expect(ok(expire, 1_060n, {}, OUTSIDER, paused)).toBe(true);
    expect(ok({ fn: "claim", matchId: MATCH_ID }, 1_070n, { state: "Expired" }, WHITE, paused)).toBe(true);
  });

  it("respects the contract's cap to the LUX", () => {
    const at = (totalLockedLux: bigint) => ({ ...STATUS, totalLockedLux });
    expect(ok(join, 1_000n, CREATED, BLACK, at(99_000_000_000n))).toBe(true);
    expect(ok(join, 1_000n, CREATED, BLACK, at(99_000_000_001n))).toBe(false);
  });

  const maxU64 = (1n << 64n) - 1n;
  const uncapped = { ...STATUS, maxStakeLux: 0n, maxTotalLockedLux: 0n, totalLockedLux: 0n };
  const create = (stakeLux: bigint, status = uncapped) =>
    evaluateAction(
      { fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux },
      { match: null, status, height: 1_000n, account: WHITE }
    );

  it.each([20n * STAKE, 100n * STAKE, 0n])("checks both seats at creation and only one at join with a %s LUX cap", (maxTotalLockedLux) => {
    const limit = maxTotalLockedLux || maxU64;
    const at = (room: bigint) => ({ ...uncapped, maxTotalLockedLux, totalLockedLux: limit - room });
    expect(create(STAKE, at(2n * STAKE)).ok).toBe(true);
    expect(create(STAKE, at(2n * STAKE - 1n)).ok).toBe(false);
    expect(ok(join, 1_000n, CREATED, BLACK, at(STAKE))).toBe(true);
    expect(ok(join, 1_000n, CREATED, BLACK, at(STAKE - 1n))).toBe(false);
  });

  it.each([
    [0n, false],
    [500n * STAKE, true],
    [1_000n * STAKE, true],
    [maxU64 / 2n, true],
    [maxU64 / 2n + 1n, false],
  ] as const)("checks the doubled prize for an uncapped entry of %s LUX", (stakeLux, allowed) => {
    expect(create(stakeLux).ok).toBe(allowed);
    const match = { ...CREATED, stake_lux: stakeLux, white_lux: stakeLux };
    expect(ok({ ...join, stakeLux }, 1_000n, match, BLACK, { ...uncapped, totalLockedLux: stakeLux })).toBe(allowed);
  });

  it("still checks a nonzero entry cap with no total cap", () => {
    const status = { ...uncapped, maxStakeLux: STAKE - 1n };
    expect(create(STAKE, status).ok).toBe(false);
    expect(ok(join, 1_000n, CREATED, BLACK, status)).toBe(false);
  });

  it("holds settle to the committed game hash", () => {
    const committed = { state: "Verification", game_hash: Array(32).fill(0x22) };
    expect(ok(settle, 1_010n, committed, OUTSIDER)).toBe(true);
    expect(ok({ ...settle, gameHash: SALT }, 1_010n, committed, OUTSIDER)).toBe(false);
  });

  it("offers a claim only to a player who is still owed", () => {
    const won = { state: "Settled", resolution: "WhiteWin", white_lux: 2_000_000_000, black_lux: 0 };
    const claim: EscrowAction = { fn: "claim", matchId: MATCH_ID };
    expect(ok(claim, 1_010n, won, WHITE)).toBe(true);
    expect(ok(claim, 1_010n, won, BLACK)).toBe(false);
    expect(ok(claim, 1_010n, won, OUTSIDER)).toBe(false);
    expect(ok({ fn: "claim_for", matchId: MATCH_ID, player: WHITE }, 1_010n, won, OUTSIDER)).toBe(true);
    expect(ok({ fn: "claim_for", matchId: MATCH_ID, player: OUTSIDER }, 1_010n, won, OUTSIDER)).toBe(false);
    expect(ok(claim, 1_010n, {}, WHITE)).toBe(false);
  });
});

describe("the wallet context", () => {
  const settled = { state: "Expired", resolution: "Expired" };

  it("pins the chain and account, and puts the stake in deposit with amount left out", async () => {
    const { wallet, sent } = fakeWallet({ account: BLACK });
    const { client } = clientOver(world({ match: rawMatch(CREATED), height: 1_000 }), wallet);
    expect(await client.submit({ fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, BLACK)).toEqual({
      kind: "sent",
      hash: TX_HASH,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.expected).toEqual({ chainId: "dusk:2", account: BLACK });
    const params = sent[0]?.params ?? {};
    expect(params).toMatchObject({
      kind: "contract_call",
      privacy: "public",
      contractId: `0x${CONTRACT}`,
      fnName: "join_match",
      deposit: "1000000000",
      gas: { limit: "30000000", price: "1" },
    });
    expect(params).not.toHaveProperty("amount");
    expect(textOfHex(params.fnArgs)).toBe(JSON.stringify(Array(32).fill(17)));
  });

  it("passes the approved account and dusk:2 to the SDK itself, not relying on its defaults", async () => {
    const { wallet } = fakeWallet();
    const state = world({ match: rawMatch(settled) });
    const write = vi.fn(async (..._: unknown[]) => ({ hash: TX_HASH }));
    const contract = { ...clientOver(state, wallet).contract, write } as unknown as DuskContract;
    const client = createEscrowClient({ entry: ENTRY, node: fakeNode(state), contract, wallet });
    await client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE);
    expect(write.mock.calls[0]?.[2]).toMatchObject({
      privacy: "public",
      chain: { chainId: "dusk:2" },
      expected: { chainId: "dusk:2", account: WHITE },
      display: { title: "Claim your $DUSK from Dusk.Chess" },
      gas: { limit: 30_000_000n, price: 1n },
    });
  });

  it("sends no deposit with a call that funds nothing", async () => {
    const { wallet, sent } = fakeWallet();
    const { client } = clientOver(world({ match: rawMatch(settled) }), wallet);
    expect((await client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE)).kind).toBe("sent");
    expect(sent[0]?.params).not.toHaveProperty("deposit");
    expect(sent[0]?.params).not.toHaveProperty("amount");
  });

  it("reads the match and status before it asks the wallet", async () => {
    const { wallet, sent } = fakeWallet();
    const state = world({ match: rawMatch(settled) });
    await clientOver(state, wallet).client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE);
    expect(state.reads.sort()).toEqual(["get_match", "get_status"]);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["on chain 1", world({ chainId: 1, match: rawMatch(settled) }), /chain 1/],
    ["on an unknown chain", world({ chainId: null, match: rawMatch(settled) }), /unknown chain/],
    ["serving another contract", world({ status: rawStatus({ contract_id: SALT }), match: rawMatch(settled) }), /different/],
    ["reporting another chain in the contract", world({ status: rawStatus({ chain_id: 1 }), match: rawMatch(settled) }), /different/],
    ["showing a call that would fail", world({ match: rawMatch() }), /isn't finished/],
    ["showing too little balance", world({ match: rawMatch(settled), balance: 29_999_999n }), /balance/],
  ])("never opens the wallet with a node %s", async (_, state, why) => {
    const { wallet, sent } = fakeWallet();
    const result = await clientOver(state, wallet).client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE);
    expect(result).toMatchObject({ kind: "not_sent", message: expect.stringMatching(why) });
    expect(sent).toHaveLength(0);
  });

  it("refuses every read from a node on another chain", async () => {
    const { client } = clientOver(world({ chainId: 1 }), fakeWallet().wallet);
    await expect(client.readMatch(MATCH_ID)).rejects.toThrow(/dusk:2/);
    await expect(client.readHeight()).rejects.toThrow(/dusk:2/);
    await expect(client.matchesWithFunds(WHITE)).rejects.toThrow(/dusk:2/);
  });

  it("shows the entry, the prize and the network in the app's own words", async () => {
    const state = world({ match: null });
    const shown = async (action: EscrowAction, account: string, match: Record<string, unknown> | null, title: string): Promise<unknown> => {
      const { wallet } = fakeWallet({ account });
      state.match = match;
      const write = vi.fn(async (..._: unknown[]) => ({ hash: TX_HASH }));
      const contract = { ...clientOver(state, wallet).contract, write } as unknown as DuskContract;
      expect((await createEscrowClient({ entry: ENTRY, node: fakeNode(state), contract, wallet }).submit(action, account)).kind).toBe("sent");
      const { display } = write.mock.calls[0]?.[2] as { display: { title: string; fields: unknown } };
      expect(display.title).toBe(title);
      return display.fields;
    };
    const create: EscrowAction = { fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux: STAKE };
    expect(await shown(create, WHITE, null, "Deposit your Dusk.Chess entry")).toEqual([
      { label: "Match", value: MATCH_ID },
      { label: "Entry", value: "1 DUSK" },
      { label: "Prize", value: "2 DUSK" },
      { label: "Opponent", value: BLACK },
      { label: "Your side", value: "White" },
      { label: "Network", value: "Dusk Testnet (dusk:2)" },
    ]);
    expect(await shown({ fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, BLACK, rawMatch(CREATED), "Deposit your Dusk.Chess entry")).toEqual([
      { label: "Match", value: MATCH_ID },
      { label: "Entry", value: "1 DUSK" },
      { label: "Prize", value: "2 DUSK" },
      { label: "Network", value: "Dusk Testnet (dusk:2)" },
    ]);
    // A call that pays nothing in names no money, but still the network.
    expect(await shown({ fn: "claim", matchId: MATCH_ID }, WHITE, rawMatch(settled), "Claim your $DUSK from Dusk.Chess")).toEqual([
      { label: "Match", value: MATCH_ID },
      { label: "Network", value: "Dusk Testnet (dusk:2)" },
    ]);
  });

  it("sends nothing if the account changes during the checks", async () => {
    const { wallet, sent, switchAccount } = fakeWallet();
    const { client } = clientOver(world({ match: rawMatch(settled) }), wallet);
    const pending = client.submit({ fn: "claim", matchId: MATCH_ID }, WHITE);
    switchAccount(BLACK);
    expect((await pending).kind).toBe("not_sent");
    expect(sent).toHaveLength(0);
  });
});

describe("after the wallet answers", () => {
  const claim: EscrowAction = { fn: "claim", matchId: MATCH_ID };
  const expired = rawMatch({ state: "Expired", resolution: "Expired" });
  /** After White's claim. Black hasn't claimed yet. */
  const claimed = rawMatch({ state: "Expired", resolution: "Expired", white_lux: 0 });

  /** `after` is what the contract shows once the wallet has been asked. */
  const run = async (options: {
    state: World;
    onSend?: () => unknown;
    after?: Record<string, unknown>;
    action?: EscrowAction;
  }) => {
    const { state, after } = options;
    const { wallet, sent } = fakeWallet({
      onSend: () => {
        if (after) state.match = after;
        return options.onSend ? options.onSend() : { hash: TX_HASH };
      },
    });
    const { client } = clientOver(state, wallet);
    const seen: TxState[] = [];
    let clock = 0;
    const end = await runAction({
      client,
      action: options.action ?? claim,
      account: WHITE,
      onState: (state) => seen.push(state),
      poll: { sleep: async () => void (clock += 60_000), now: () => clock },
    });
    return { end, sent, seen, client };
  };
  const lostContact = () => {
    throw Object.assign(new Error("port closed"), { code: 4900 });
  };

  it("never resends an unknown outcome, and stays locked", async () => {
    const { end, sent } = await run({ onSend: lostContact, state: world({ match: expired }) });
    expect(end).toMatchObject({ phase: "unknown", visible: false });
    expect(isLocked(end)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("treats an unreadable wallet reply as unknown, not as unsent", async () => {
    const { end, sent } = await run({ onSend: () => ({ hash: "nonsense" }), state: world({ match: expired }) });
    expect(end.phase).toBe("unknown");
    expect(sent).toHaveLength(1);
  });

  it("follows the hash of an unknown outcome when the wallet gives one", async () => {
    const onSend = () => {
      throw Object.assign(new Error("lost"), { code: 4900, data: { reason: "outcome_unknown", hash: TX_HASH } });
    };
    const { end, sent } = await run({ onSend, state: world({ match: expired, tx: txFor(claim) }), after: claimed });
    expect(end).toMatchObject({ phase: "final", hash: TX_HASH });
    expect(sent).toHaveLength(1);
  });

  it("says plainly that a declined request sent nothing", async () => {
    const onSend = () => {
      throw Object.assign(new Error("no"), { code: 4001 });
    };
    const { end } = await run({ onSend, state: world({ match: expired }) });
    expect(end).toMatchObject({ phase: "not_sent", message: expect.stringContaining("Nothing was sent") });
    expect(isLocked(end)).toBe(false);
  });

  it("doesn't call a transaction done before it is final", async () => {
    const { end, seen } = await run({ state: world({ match: expired, tx: txFor(claim, { isFinal: false }) }) });
    expect(end.phase).toBe("timeout");
    expect(seen.some((state) => state.phase === "final")).toBe(false);
  });

  it("stays locked after a timeout, because the sent transaction can still land, until a recheck settles it", async () => {
    const state = world({ match: expired, tx: txFor(claim, { isFinal: false }) });
    const { end, sent, client } = await run({ state });
    expect(end).toMatchObject({ phase: "timeout", hash: TX_HASH });
    expect(isLocked(end)).toBe(true);
    // Still not final: the same state comes back, still locked, and nothing was sent again.
    expect(await recheckAction(client, end)).toBe(end);
    state.tx = txFor(claim);
    state.match = claimed;
    const settled = await recheckAction(client, end);
    expect(settled).toMatchObject({ phase: "final", hash: TX_HASH });
    expect(isLocked(settled)).toBe(false);
    expect(sent).toHaveLength(1);
    // What "Dismiss" leaves behind.
    expect(isLocked(null)).toBe(false);
  });

  it("reads the match again after WrongState, and accepts someone else's identical result", async () => {
    const state = world({ match: expired, tx: txFor(claim, { error: "Panic: NotClaimable" }) });
    const { wallet } = fakeWallet({
      onSend: () => {
        state.match = rawMatch({ state: "Claimed", resolution: "Expired", white_lux: 0, black_lux: 0 });
        return { hash: TX_HASH };
      },
    });
    const end = await runAction({
      client: clientOver(state, wallet).client,
      action: claim,
      account: WHITE,
      onState: () => {},
    });
    expect(end).toMatchObject({ phase: "failed", alreadyDone: true });
  });

  it("doesn't mistake another failure for a lost race", async () => {
    const { end } = await run({ state: world({ match: expired, tx: txFor(claim, { error: "Panic: PayoutRejected: x" }) }) });
    expect(end).toMatchObject({ phase: "failed", alreadyDone: false, message: expect.stringContaining("PayoutRejected") });
    expect(["WrongState", "NotClaimable", "NothingToClaim"].every((code) => mayBeLostRace(`wrapped: Panic: ${code}`))).toBe(true);
    expect(mayBeLostRace("Panic: BadAttestation")).toBe(false);
    expect(panicCode("out of gas")).toBeNull();
  });

  it("recognises each action's effect on chain", () => {
    const visible = (action: EscrowAction, change: Record<string, unknown>) => effectVisible(action, WHITE, record(change), STATUS);
    expect(visible({ fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, {})).toBe(true);
    expect(visible({ fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, CREATED)).toBe(false);
    expect(visible({ fn: "cancel_match", matchId: MATCH_ID }, { state: "Void", resolution: "Cancelled" })).toBe(true);
    expect(visible({ fn: "cancel_match", matchId: MATCH_ID }, { state: "Void", resolution: "Void" })).toBe(false);
    expect(visible(claim, { state: "Drawn", resolution: "Draw", white_lux: 0 })).toBe(true);
    expect(visible(claim, { state: "Drawn", resolution: "Draw" })).toBe(false);
    expect(effectVisible({ fn: "set_paused", paused: true }, WHITE, null, STATUS)).toBe(false);
    expect(effectVisible({ fn: "set_paused", paused: false }, WHITE, null, STATUS)).toBe(true);
  });

  it("accepts a claim only with its own receipt and its effect on chain", async () => {
    const { end } = await run({ state: world({ match: expired, tx: txFor(claim) }), after: claimed });
    expect(end).toMatchObject({ phase: "final", hash: TX_HASH, blockHeight: 1_000 });
  });

  // A final join receipt once came back for a claim and was logged as a passing claim.
  it("never reports a claim as final from a join_match receipt, even when the effect is visible", async () => {
    for (const after of [expired, claimed]) {
      const { end, seen, sent } = await run({ state: world({ match: expired, tx: joinTx() }), after });
      expect(end).toMatchObject({ phase: "mismatch", hash: TX_HASH, visible: after === claimed });
      expect(seen.some((state) => state.phase === "final")).toBe(false);
      expect(isLocked(end)).toBe(true);
      expect(sent).toHaveLength(1);
    }
  });

  it.each<[string, NodeTransaction["callData"], RegExp]>([
    ["no contract call", null, /no contract call/],
    ["another contract", { contractId: SALT, fnName: "claim", data: jsonArgs(argsOf(claim)) }, /another contract/],
    ["another match", { contractId: CONTRACT, fnName: "claim", data: jsonArgs(bytes32(GAME_HASH)) }, /other arguments/],
    ["extra argument bytes", { contractId: CONTRACT, fnName: "claim", data: `${jsonArgs(argsOf(claim))}00` }, /other arguments/],
    ["unreadable arguments", { contractId: CONTRACT, fnName: "claim", data: "zz" }, /other arguments/],
  ])("refuses a final receipt with %s, failed or not", async (_, callData, why) => {
    for (const error of [null, "Panic: NotClaimable"]) {
      const { end } = await run({ state: world({ match: expired, tx: joinTx({ callData, error }) }), after: claimed });
      expect(end).toMatchObject({ phase: "mismatch", message: expect.stringMatching(why) });
    }
  });

  it("accepts the same call when the node writes it with 0x and capitals", async () => {
    const callData = { contractId: `0x${CONTRACT.toUpperCase()}`, fnName: "claim", data: `0x${jsonArgs(argsOf(claim)).toUpperCase()}` };
    expect((await run({ state: world({ match: expired, tx: joinTx({ callData }) }), after: claimed })).end.phase).toBe("final");
  });

  it.each([
    ["doesn't show the effect", expired, false],
    ["can't be read", { nonsense: true }, null],
  ])("holds back a matching receipt while the contract %s, then confirms it on a recheck", async (_, after, visible) => {
    const state = world({ match: expired, tx: txFor(claim) });
    const { end, client } = await run({ state, after });
    expect(end).toMatchObject({ phase: "uncorroborated", visible });
    expect(isLocked(end)).toBe(true);
    expect(await recheckAction(client, end)).toMatchObject({ phase: "uncorroborated" });

    state.match = claimed;
    expect(await recheckAction(client, end)).toMatchObject({ phase: "final", hash: TX_HASH });
  });

  it("waits for a node that answers a moment behind before it calls the effect missing", async () => {
    const state = world({ match: expired, tx: txFor(claim) });
    const { wallet } = fakeWallet();
    const end = await runAction({
      client: clientOver(state, wallet).client,
      action: claim,
      account: WHITE,
      onState: () => {},
      poll: { sleep: async () => void (state.match = claimed) },
    });
    expect(end.phase).toBe("final");
  });

  it.each<[string, EscrowAction, Record<string, unknown>]>([
    [
      "begin_verification",
      { fn: "begin_verification", matchId: MATCH_ID, gameHash: GAME_HASH, signature: SIGNATURE },
      { state: "Verification", verification_at: 1_010 },
    ],
    [
      "settle",
      { fn: "settle", matchId: MATCH_ID, outcome: "Draw", gameHash: GAME_HASH, signature: SIGNATURE },
      { state: "Drawn", resolution: "Draw" },
    ],
  ])("needs the requested game hash on chain before %s is final", async (_, action, change) => {
    const end = async (byte: number) =>
      (await run({ action, state: world({ tx: txFor(action) }), after: rawMatch({ ...change, game_hash: Array(32).fill(byte) }) })).end;
    expect(await end(0x22)).toMatchObject({ phase: "final" });
    expect(await end(0x33)).toMatchObject({ phase: "uncorroborated", visible: false });
  });

  // Wallets may prefix the hash, and it was once dropped.
  it.each([`0x${TX_HASH}`, `0X${TX_HASH.toUpperCase()}`, TX_HASH.toUpperCase()])("keeps and follows the unknown hash %s", async (hash) => {
    const onSend = () => {
      throw Object.assign(new Error("lost"), { code: 4900, data: { reason: "outcome_unknown", hash } });
    };
    const { end } = await run({ onSend, state: world({ match: expired, tx: txFor(claim) }), after: claimed });
    expect(end).toMatchObject({ phase: "final", hash: TX_HASH });
  });

  it.each(["0x", `0x${"ab".repeat(31)}`, `${TX_HASH}00`, 7])("still refuses %s as a hash", async (hash) => {
    const onSend = () => {
      throw Object.assign(new Error("lost"), { code: 4900, data: { reason: "outcome_unknown", hash } });
    };
    expect((await run({ onSend, state: world({ match: expired }) })).end).toMatchObject({ phase: "unknown", hash: null });
  });

  it("keeps a known hash through a timeout, calls the effect provisional, and settles once it is final", async () => {
    const onSend = () => {
      throw Object.assign(new Error("lost"), { code: 4900, data: { reason: "outcome_unknown", hash: `0x${TX_HASH}` } });
    };
    const state = world({ match: expired, tx: txFor(claim, { isFinal: false }) });
    const { end, client } = await run({ onSend, state, after: claimed });
    expect(end).toMatchObject({ phase: "unknown", visible: true, hash: TX_HASH });
    expect(isLocked(end)).toBe(true);

    expect(await recheckAction(client, end)).toMatchObject({ phase: "unknown", visible: true });
    state.tx = txFor(claim);
    expect(await recheckAction(client, end)).toMatchObject({ phase: "final", hash: TX_HASH });
  });

  it("calls the effect of an unknown send without a hash provisional, never done", async () => {
    const { end, client } = await run({ onSend: lostContact, state: world({ match: expired }), after: claimed });
    expect(end).toMatchObject({ phase: "unknown", visible: true, hash: null });
    expect(isLocked(end)).toBe(true);
    expect(await recheckAction(client, end)).toMatchObject({ phase: "unknown", visible: true, hash: null });
  });

  it("checks the game hash and the agreed terms before it calls an effect visible", () => {
    const visible = (action: EscrowAction, change: Record<string, unknown>) => effectVisible(action, WHITE, record(change), STATUS);
    const game_hash = Array(32).fill(0x22);
    const settle: EscrowAction = { fn: "settle", matchId: MATCH_ID, outcome: "Draw", gameHash: GAME_HASH, signature: SIGNATURE };
    expect(visible(settle, { state: "Drawn", resolution: "Draw", game_hash })).toBe(true);
    expect(visible(settle, { state: "Drawn", resolution: "Draw", game_hash: Array(32).fill(0x33) })).toBe(false);
    expect(visible(settle, { state: "Settled", resolution: "WhiteWin", game_hash })).toBe(false);
    const verify: EscrowAction = { fn: "begin_verification", matchId: MATCH_ID, gameHash: GAME_HASH, signature: SIGNATURE };
    expect(visible(verify, { state: "Verification", verification_at: 1_010, game_hash })).toBe(true);
    expect(visible(verify, { state: "Verification", verification_at: 1_010 })).toBe(false);
    // Settled without a verification step, by the same hash.
    expect(visible(verify, { state: "Drawn", resolution: "Draw", game_hash })).toBe(false);
    const create: EscrowAction = { fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux: STAKE };
    expect(visible(create, CREATED)).toBe(true);
    expect(visible({ ...create, stakeLux: STAKE * 2n }, CREATED)).toBe(false);
    expect(visible({ ...create, opponent: OUTSIDER }, CREATED)).toBe(false);
    expect(effectVisible(claim, OUTSIDER, record({ state: "Claimed", white_lux: 0, black_lux: 0 }), STATUS)).toBe(false);
  });
});

describe("one spelling of every ID", () => {
  /** Letters in every ID, because digits look the same in capitals. */
  const [ID, HASH, SALTY] = ["ab".repeat(32), "cd".repeat(32), "ef".repeat(32)];
  const spellings: [string, (hex: string) => string][] = [
    ["in capitals", (hex) => hex.toUpperCase()],
    ["with 0x", (hex) => `0x${hex}`],
    ["with 0X and capitals", (hex) => `0X${hex.toUpperCase()}`],
    ["with spaces around it", (hex) => ` ${hex}\n`],
  ];
  const settle = (write: (hex: string) => string = (hex) => hex): EscrowAction => ({ fn: "settle", matchId: write(ID), outcome: "Draw", gameHash: write(HASH), signature: SIGNATURE });
  const hashOnChain = { game_hash: Array(32).fill(0xcd) };

  it.each(spellings)("makes no difference to the checks, the call or the effect: %s", async (_, write) => {
    const create = (w: (hex: string) => string): EscrowAction => ({ fn: "create_match", matchId: w(ID), salt: w(SALTY), opponent: BLACK, creatorSide: "White", stakeLux: STAKE });
    const verify = (w: (hex: string) => string): EscrowAction => ({ fn: "begin_verification", matchId: w(ID), gameHash: w(HASH), signature: SIGNATURE });
    const same = (hex: string): string => hex;
    for (const each of [create, verify, settle]) {
      expect(canonicalAction(each(write))).toEqual(each(same));
      expect(argsOf(each(write))).toEqual(argsOf(each(same)));
    }
    const context = { match: record({ state: "Verification", ...hashOnChain }), status: STATUS, height: 1_010n, account: OUTSIDER };
    expect(evaluateAction(settle(write), context)).toEqual({ ok: true });
    expect(effectVisible(settle(write), OUTSIDER, record({ state: "Drawn", resolution: "Draw", ...hashOnChain }), STATUS)).toBe(true);
    expect(effectVisible(verify(write), OUTSIDER, record({ state: "Verification", verification_at: 1_010, ...hashOnChain }), STATUS)).toBe(true);
  });

  it.each(spellings)("ends in a final transaction, not in a mismatch: %s", async (_, write) => {
    const state = world({ match: rawMatch({ state: "Verification", verification_at: 1_005, ...hashOnChain }), tx: txFor(settle()) });
    const { wallet, sent } = fakeWallet({
      onSend: () => {
        state.match = rawMatch({ state: "Drawn", resolution: "Draw", verification_at: 1_005, ...hashOnChain });
        return { hash: TX_HASH };
      },
    });
    const end = await runAction({ client: clientOver(state, wallet).client, action: settle(write), account: WHITE, onState: () => {}, poll: { sleep: async () => {} } });
    expect(end).toMatchObject({ phase: "final", action: { matchId: ID, gameHash: HASH } });
    expect(textOfHex(sent[0]?.params.fnArgs)).toBe(textOfHex(jsonArgs(argsOf(settle()))));
  });

  it("asks nobody about an ID that isn't one", async () => {
    const bad = settle(() => "ab".repeat(31));
    expect(evaluateAction(bad, { match: record(), status: STATUS, height: 1_010n, account: WHITE })).toEqual({ ok: false, reason: "The match ID must be 64 hex characters." });
    const { wallet, sent } = fakeWallet();
    const state = world();
    const { client } = clientOver(state, wallet);
    expect(await runAction({ client, action: bad, account: WHITE, onState: () => {} })).toMatchObject({ phase: "not_sent", message: expect.stringContaining("64 hex") });
    expect(await client.submit(bad, WHITE)).toMatchObject({ kind: "not_sent", reason: "preflight" });
    expect([sent, state.reads]).toEqual([[], []]);
  });

  it("holds for the proof of a deposit as well", async () => {
    const state = world({ match: rawMatch(), tx: joinTx({ callData: { contractId: CONTRACT, fnName: "join_match", data: ID } }) });
    const { client } = clientOver(state, fakeWallet().wallet);
    const want = { joinTxHash: TX_HASH, white: WHITE, black: BLACK, stakeLux: STAKE };
    for (const [, write] of spellings) expect(await client.verifyFunding({ ...want, matchId: write(ID) })).toMatchObject({ status: "funded" });
    expect(await client.verifyFunding({ ...want, matchId: HASH })).toMatchObject({ status: "rejected", why: "other match" });
  });
});
