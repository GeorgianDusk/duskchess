/**
 * What Dusk.Chess already depends on: the package root, its nine wallet titles and its `dusk:2` defaults. The lists are
 * written out by hand, so that a change to the source can't change them too.
 */
import type { DuskContract } from "@dusk-network/connect";
import { describe, expect, it, vi } from "vitest";
import * as core from "@duskchess/escrow-client/core";
import * as root from "@duskchess/escrow-client";
import type {
  ActionContext, ContractEntry, ContractRegistry, EscrowAction, EscrowClient, EscrowFn, EscrowStatus, ExpectedCall, ExpectedFunding,
  FinalityResult, FundingVerdict, FundsList, FundsPage, MatchRecord, MatchState, NodeFacts, Outcome, RecoverableMatch, RecoverableMatches,
  RecoveryPlan, RecoveryStep, Resolution, Side, SubmitResult, TxProgress, TxState, Verdict,
} from "@duskchess/escrow-client";
import type { RecoverableMatch as CoreMatch, RecoverableMatches as CoreMatches } from "@duskchess/escrow-client/core";
import {
  BLACK, clientOver, CONTRACT, CREATED, ENTRY, fakeNode, fakeWallet, GAME_HASH, MATCH_ID, OUTSIDER, rawMatch, record, SALT, SIGNATURE, STAKE, TX_HASH,
  WHITE, world,
} from "./fixtures.ts";

/** Every type the root had before the core existed. The typecheck fails if one of them goes. */
export type RootTypes = [
  ActionContext, ContractEntry, ContractRegistry, EscrowAction, EscrowClient, EscrowFn, EscrowStatus, ExpectedCall, ExpectedFunding,
  FinalityResult, FundingVerdict, FundsList, FundsPage, MatchRecord, MatchState, NodeFacts, Outcome, RecoverableMatch, RecoverableMatches,
  RecoveryPlan, RecoveryStep, Resolution, Side, SubmitResult, TxProgress, TxState, Verdict,
];
/** And the two that come with `readRecoverableMatches`, from the core. */
export type CoreTypes = [CoreMatch, CoreMatches];

/** Every value the root had before the core existed. */
const ROOT_EXPORTS = [
  "aboutDuration", "ADDRESS_PLACEHOLDER", "argsOf", "BLOCK_SECONDS", "blocksLeft", "buildRegistry", "bytes32", "callMismatch", "canonicalAction",
  "checkFunding", "ContractReadError", "createEscrowClient", "creatorOf", "DEADLINE_SAFETY_BUFFER_BLOCKS", "decodeFundsPage", "decodeMatch",
  "decodeStatus", "DEFAULT_GAS_LIMIT", "DEFAULT_GAS_PRICE", "DEFAULT_NODE_URL", "DeploymentError", "depositOf", "deriveMatchId", "effectVisible",
  "evaluateAction", "expiryHeight", "findJoinTx", "FIRST_CURSOR", "formatDusk", "heldFor", "hexOfBytes32", "isLocked", "isPayable",
  "loadRecoverable", "lookForEffect", "MATCH_STATES", "matchIdOf", "MAX_FUNDS_PAGES", "MAX_RECORD_AGE_BLOCKS", "mayBeLostRace", "openEscrow",
  "opponentOf", "OUTCOMES", "panicCode", "parseAccount", "parseBytes32Hex", "parseHex64", "parseSignature", "PHASE0_CONTRACT_ID",
  "PHASE0_DRIVER_FILE", "PHASE0_DRIVER_SHA256", "PHASE1_DRIVER_FILE", "PHASE1_DRIVER_SHA256", "planRecovery", "pollFinality", "randomSalt",
  "readAllPages", "readRecoverableMatches", "recheckAction", "RECORDS_PER_PAGE", "recoveryCommand", "RESOLUTIONS", "runAction", "SIDES",
  "staleRecords", "TESTNET_CHAIN_ID", "TESTNET_CHAIN_NUMBER", "toU64", "validateStakeLux", "ValueError",
];

describe("the public exports", () => {
  it("keeps every export the app had", () => {
    expect(ROOT_EXPORTS.filter((name) => !(name in root))).toEqual([]);
  });

  it("shares everything with the core, except the two functions that carry the Dusk.Chess preset", () => {
    const differs = Object.keys(core).filter((name) => core[name as keyof typeof core] !== root[name as keyof typeof core]);
    expect(differs.sort()).toEqual(["createEscrowClient", "openEscrow"]);
  });

  it("reads recoverable matches through both entries, six at a time, without losing an unreadable one", async () => {
    expect(core.readRecoverableMatches).toBe(root.readRecoverableMatches);
    const ids = Array.from({ length: 14 }, (_, i) => i.toString(16).repeat(64));
    let running = 0;
    let most = 0;
    const readMatch = async (id: string): Promise<MatchRecord | null> => {
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 1));
      running--;
      if (id === ids[7]) throw new Error("timed out");
      return id === ids[8] ? null : record();
    };
    const found = await core.readRecoverableMatches({ readMatch }, ids);
    expect(found.map((f) => f.matchId)).toEqual(ids);
    expect(most).toBe(6);
    expect(found[7]).toEqual({ matchId: ids[7], match: null, error: "timed out" });
    expect(found[8]).toEqual({ matchId: ids[8], match: null, error: null });
    expect(found.filter((f) => f.match !== null)).toHaveLength(12);
  });
});

describe("the Dusk.Chess preset", () => {
  const settled = { state: "Settled", resolution: "WhiteWin", white_lux: 2_000_000_000, black_lux: 0 };
  const proof = { matchId: MATCH_ID, gameHash: GAME_HASH, signature: SIGNATURE };
  const calls: [title: string, action: EscrowAction, account: string, match: Record<string, unknown> | null, height?: number][] = [
    ["Deposit your Dusk.Chess entry", { fn: "create_match", matchId: MATCH_ID, salt: SALT, opponent: BLACK, creatorSide: "White", stakeLux: STAKE }, WHITE, null],
    ["Deposit your Dusk.Chess entry", { fn: "join_match", matchId: MATCH_ID, stakeLux: STAKE }, BLACK, rawMatch(CREATED)],
    ["Cancel Dusk.Chess match", { fn: "cancel_match", matchId: MATCH_ID }, WHITE, rawMatch(CREATED)],
    ["Submit Dusk.Chess game", { fn: "begin_verification", ...proof }, WHITE, rawMatch()],
    ["Submit Dusk.Chess result", { fn: "settle", ...proof, outcome: "WhiteWin" }, WHITE, rawMatch()],
    ["Close Dusk.Chess match", { fn: "expire", matchId: MATCH_ID }, WHITE, rawMatch(), 1_060],
    ["Claim your $DUSK from Dusk.Chess", { fn: "claim", matchId: MATCH_ID }, WHITE, rawMatch(settled)],
    ["Send Dusk.Chess payout to its owner", { fn: "claim_for", matchId: MATCH_ID, player: WHITE }, OUTSIDER, rawMatch(settled)],
    ["Change Dusk.Chess pause setting", { fn: "set_paused", paused: true }, OUTSIDER, null],
  ];

  it("has a title for each of the nine calls", () => {
    expect(new Set(calls.map(([, action]) => action.fn)).size).toBe(9);
    expect(root.resolveClientConfig(root.DUSKCHESS_CLIENT_CONFIG).titles).toEqual(
      Object.fromEntries(calls.map(([title, action]) => [action.fn, title]))
    );
  });

  it.each(calls)("shows \"%s\" in the wallet, on dusk:2 with the same fee as before", async (title, action, account, match, height = 1_010) => {
    const { wallet } = fakeWallet({ account });
    const state = world({ match, height });
    const write = vi.fn(async (..._: unknown[]) => ({ hash: TX_HASH }));
    const contract = { ...clientOver(state, wallet).contract, write } as unknown as DuskContract;
    const client = root.createEscrowClient({ entry: ENTRY, node: fakeNode(state), contract, wallet });
    expect(await client.submit(action, account)).toEqual({ kind: "sent", hash: TX_HASH });
    expect(write.mock.calls[0]?.[0]).toBe(action.fn);
    expect(write.mock.calls[0]?.[2]).toMatchObject({
      gas: { limit: 30_000_000n, price: 1n },
      chain: { chainId: "dusk:2" },
      expected: { chainId: "dusk:2", account },
      display: { title },
    });
  });

  it("opens with no config at all, and keeps its name when only a fee changes", () => {
    const options = { entry: ENTRY, nodeUrl: "https://node.example", wallet: fakeWallet().wallet };
    expect(root.openEscrow(options).config).toEqual({
      ...root.resolveClientConfig(root.DUSKCHESS_CLIENT_CONFIG),
      appName: "Dusk.Chess",
      chain: { chainId: "dusk:2", chainNumber: 2, networkLabel: "Dusk Testnet", walletNetwork: "testnet" },
      gasLimit: 30_000_000n,
      gasPrice: 1n,
      deadlineSafetyBufferBlocks: 3n,
    });
    expect(root.openEscrow({ ...options, config: { gasLimit: 40_000_000n } }).config).toMatchObject({ appName: "Dusk.Chess", gasLimit: 40_000_000n });
  });

  it("writes the same recovery command with or without the preset's config", () => {
    const claim = { fnName: "claim" as const, contractId: CONTRACT, matchId: MATCH_ID, address: WHITE };
    const expected = `rusk-wallet --network testnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim --fn-args ${MATCH_ID} --gas-limit 30000000`;
    expect(root.recoveryCommand(claim)).toBe(expected);
    expect(root.recoveryCommand({ ...claim, config: root.resolveClientConfig(root.DUSKCHESS_CLIENT_CONFIG) })).toBe(expected);
  });
});
