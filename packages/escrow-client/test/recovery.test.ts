/** Threat model A15: getting money back with nothing but a node. */
import { bytesToHex, encodeDriverJson } from "@dusk-network/connect";
import { describe, expect, it } from "vitest";
import { argsOf } from "#actions";
import { ADDRESS_PLACEHOLDER, aboutDuration, loadRecoverable, planRecovery, recoveryCommand, staleRecords } from "#recovery";
import { realDriver } from "./chain.ts";
import { BLACK, CONTRACT, CREATED, GAME_HASH, MATCH_ID, OUTSIDER, record, WHITE } from "./fixtures.ts";

describe("the next step, for every state and height", () => {
  const next = (change: Record<string, unknown>, height: bigint, viewer: string | null = WHITE, signer?: string | null) =>
    planRecovery({ match: record(change), height, viewer, ...(signer === undefined ? {} : { signer }) });

  it.each([1_000n, 1_019n, 1_020n, 1_021n, 9_999n])("lets the creator cancel then claim at height %s", (height) => {
    expect(next(CREATED, height)).toMatchObject({
      step: "cancel", fnName: "cancel_match", then: "claim", amountLux: 1_000_000_000n,
      headline: "Nobody joined", detail: "Cancel the match, then claim your 1 DUSK.",
    });
  });

  it("makes everyone else wait for join_deadline, then expire", () => {
    expect(next(CREATED, 1_019n, BLACK)).toMatchObject({ step: "wait", fnName: null, blocksRemaining: 1n });
    for (const height of [1_020n, 1_021n]) {
      // Black never paid in, so the money goes back to White.
      expect(next(CREATED, height, BLACK)).toMatchObject({ step: "expire", then: "claim_for", beneficiary: WHITE });
    }
  });

  it.each(["Funded", "Verification"])("counts down to settlement_deadline from %s, then expires", (state) => {
    expect(next({ state }, 1_030n)).toMatchObject({
      step: "wait",
      fnName: null,
      blocksRemaining: 30n,
      headline: "Refund opens in ~5 min",
      detail: "If there's no result by then, both players can get their entry back.",
    });
    expect(next({ state, settlement_deadline: 1_360 }, 1_000n).headline).toBe("Refund opens in ~60 min");
    expect(next({ state }, 1_059n)).toMatchObject({ step: "wait", headline: "Refund opens in ~10 s" });
    for (const height of [1_060n, 1_061n]) {
      expect(next({ state }, height)).toMatchObject({
        step: "expire", fnName: "expire", then: "claim",
        headline: "Refund ready", detail: "This match ran out of time. Close it, then claim the entry.",
      });
      expect(next({ state }, height, BLACK)).toMatchObject({ step: "expire", then: "claim", beneficiary: BLACK });
    }
  });

  it.each(["Settled", "Drawn", "Void", "Expired"])("claims from %s at any height", (state) => {
    for (const height of [1_001n, 1_060n, 9_999n]) {
      expect(next({ state }, height)).toMatchObject({
        step: "claim", fnName: "claim", then: null, beneficiary: WHITE,
        detail: "This match is finished. Claim sends it to your wallet.",
      });
    }
  });

  it("uses claim_for when the connected account isn't the one owed", () => {
    expect(next({ state: "Expired" }, 1_060n, WHITE, OUTSIDER)).toMatchObject({
      step: "claim_for", beneficiary: WHITE, detail: "This can only go to the player it belongs to.",
    });
    expect(next({ state: "Expired" }, 1_060n, null)).toMatchObject({ step: "claim_for", beneficiary: WHITE });
    expect(next({ state: "Funded" }, 1_060n, WHITE, OUTSIDER)).toMatchObject({ step: "expire", then: "claim_for" });
    // Someone else can't cancel for the creator.
    expect(next(CREATED, 1_000n, WHITE, OUTSIDER)).toMatchObject({ step: "wait" });
  });

  it("offers the loser nothing of their own, only the winner's payout", () => {
    const won = { state: "Settled", resolution: "WhiteWin", white_lux: 2_000_000_000, black_lux: 0 };
    expect(next(won, 1_010n, BLACK)).toMatchObject({ step: "claim_for", beneficiary: WHITE, amountLux: 2_000_000_000n });
  });

  it("stops at Claimed, and separates a missing match from an empty one", () => {
    expect(next({ state: "Claimed", white_lux: 0, black_lux: 0 }, 2_000n)).toMatchObject({
      step: "done", fnName: null, headline: "All paid out", detail: "Nothing left to claim from this match.",
    });
    expect(planRecovery({ match: null, height: 1n, viewer: WHITE })).toMatchObject({ step: "unknown_match", fnName: null });
  });

  it("writes durations a person can use", () => {
    expect([1n, 8n, 9n, 60n, 540n, 2_700n].map((n) => aboutDuration(n))).toEqual([
      "~10 s",
      "~80 s",
      "~2 min",
      "~10 min",
      "~1 h 30 min",
      "~7 h 30 min",
    ]);
  });
});

describe("the rusk-wallet commands", () => {
  it.each(["expire", "cancel_match", "claim"] as const)("writes the exact %s command", (fnName) => {
    expect(recoveryCommand({ fnName, contractId: `0x${CONTRACT}`, matchId: MATCH_ID, address: WHITE })).toBe(
      `rusk-wallet --network testnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name ${fnName} --fn-args ${MATCH_ID} --gas-limit 30000000`
    );
  });

  it("uses a shell-safe placeholder when no account is known", () => {
    const text = recoveryCommand({ fnName: "expire", contractId: CONTRACT, matchId: MATCH_ID, address: null });
    expect(text).toContain(`--address ${ADDRESS_PLACEHOLDER} `);
    expect(text).toMatch(/^[\w. -]+$/);
  });

  it("refuses anything that could add to the command", () => {
    const base = { fnName: "expire" as const, contractId: CONTRACT, matchId: MATCH_ID, address: WHITE };
    expect(() => recoveryCommand({ ...base, address: "x; echo hi" })).toThrow();
    expect(() => recoveryCommand({ ...base, matchId: `${MATCH_ID} --deposit 5` })).toThrow();
    expect(() => recoveryCommand({ ...base, contractId: "$(id)" })).toThrow();
  });

  it("writes claim_for only with the driver's whole bytes for this match", async () => {
    const base = { fnName: "claim_for" as const, contractId: CONTRACT, matchId: MATCH_ID, address: WHITE };
    const encode = async (matchId: string): Promise<string> =>
      bytesToHex((await realDriver("phase1")).encodeInputFn("claim_for", encodeDriverJson(argsOf({ fn: "claim_for", matchId, player: BLACK }))));
    const encodedArgs = await encode(MATCH_ID);
    // The match ID, then the archived public key.
    expect(encodedArgs).toHaveLength(2 * 232);
    expect(recoveryCommand({ ...base, encodedArgs })).toBe(
      `rusk-wallet --network testnet contract-call --address ${WHITE} --contract-id ${CONTRACT} --fn-name claim_for --fn-args ${encodedArgs} --gas-limit 30000000`
    );
    for (const bad of [undefined, null, "", `${MATCH_ID}aa`, MATCH_ID, encodedArgs.slice(0, -2), `${encodedArgs}00`, `${encodedArgs.slice(0, -2)} 1`, await encode(GAME_HASH)]) {
      expect(() => recoveryCommand({ ...base, ...(bad === undefined ? {} : { encodedArgs: bad }) }), String(bad)).toThrow(/encoded/);
    }
  });
});

describe("the list of matches", () => {
  const ids = Array.from({ length: 8 }, (_, i) => String(i).repeat(64));
  const asked: (string | undefined)[] = [];
  const escrow = (truncated: boolean) => ({
    matchesWithFunds: async (_: string, after?: string) => {
      asked.push(after);
      return { ids, truncated, nextCursor: truncated ? GAME_HASH : null };
    },
    readMatch: async (id: string) => {
      if (id === ids[3]) throw new Error("timed out");
      return record();
    },
  });

  it("names every match even when one can't be read", async () => {
    const { matches, truncated } = await loadRecoverable(escrow(false), WHITE);
    expect(matches.map((f) => f.matchId)).toEqual(ids);
    expect(matches.filter((f) => f.error)).toEqual([{ matchId: ids[3], match: null, error: "timed out" }]);
    expect(truncated).toBe(false);
  });

  it("passes on that some may be missing, and the cursor both ways", async () => {
    asked.length = 0;
    expect(await loadRecoverable(escrow(true), WHITE)).toMatchObject({ truncated: true, nextCursor: GAME_HASH });
    expect(await loadRecoverable(escrow(false), WHITE, GAME_HASH)).toMatchObject({ truncated: false, nextCursor: null });
    expect(asked).toEqual([undefined, GAME_HASH]);
  });

  it("calls a record old after six blocks, or as soon as a read fails", () => {
    expect(staleRecords({ readAt: 100n, height: 106n, error: null })).toBeNull();
    expect(staleRecords({ readAt: 100n, height: 107n, error: null })).toMatch(/block 100.*block 107/);
    expect(staleRecords({ readAt: 100n, height: 100n, error: "offline" })).toBe("offline");
  });

  it("trusts no record while the chain's height is unknown or behind it", () => {
    expect(staleRecords({ readAt: 100n, height: null, error: null })).toMatch(/block 100.*isn't known/);
    expect(staleRecords({ readAt: 100n, height: 99n, error: null })).toMatch(/block 100.*block 99/);
    expect(staleRecords({ readAt: 100n, height: 0n, error: null })).not.toBeNull();
    expect(staleRecords({ readAt: 100n, height: 100n, error: null })).toBeNull();
  });
});
