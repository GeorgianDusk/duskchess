// @vitest-environment jsdom
/** §3.4: nobody signs what this browser hasn't checked, and nobody needs the server to get paid. */
import { encodeDriverJson } from "@dusk-network/connect";
import type { EscrowView, MatchView } from "@duskchess/protocol";
import { act, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { realDriver, type FakeChain } from "../../../packages/escrow-client/test/chain.ts";
import {
  BLACK,
  CONTRACT,
  CREATED,
  fakeWallet,
  GAME_HASH,
  GOLDEN_MATCH_ID,
  OUTSIDER,
  record,
  SALT,
  SIGNATURE,
  STATUS,
  TX_HASH,
  WHITE,
} from "../../../packages/escrow-client/test/fixtures.ts";
import { ChainProvider } from "../src/chain/context";
import { navigate } from "../src/lib/route";
import { checkRecord } from "../src/staked/record";
import { selfService, useHashOnChain } from "../src/staked/StakedPanel";
import { agreedFor, agreeTo } from "../src/staked/terms";
import { FakeServer, finished, invite, MATCH, matchView, CODE, uuid } from "./fake-server";
import { button, cleanUp, click, fakeChain, hasButton, heldFetch, pollNow, REGISTRY, settle, show as render, showApp, text, until, type Hold } from "./render";

afterEach(cleanUp);

const ESCROW: EscrowView = {
  contractId: CONTRACT,
  escrowMatchId: GOLDEN_MATCH_ID,
  salt: SALT,
  opponentAccount: BLACK,
  creator: "white",
  stakeLux: "1000000000",
  state: "AWAITING_CREATE",
  settlementDeadline: null,
  settlement: null,
};
const staked = (change: Partial<MatchView> = {}, escrow: Partial<EscrowView> = {}): MatchView =>
  matchView({ kind: "STAKED", phase: "FUNDING", escrow: { ...ESCROW, ...escrow }, ...change });

const onChain = (match: Record<string, unknown> | null, change: Partial<FakeChain> = {}): FakeChain =>
  fakeChain({ escrows: { [CONTRACT]: { driver: "phase1", status: STATUS, matches: match ? { [GOLDEN_MATCH_ID]: record(match) } : {} } }, ...change });

async function open(view: MatchView, options: { account?: string; chain?: FakeChain; server?: FakeServer; hold?: Hold } = {}) {
  const { account = WHITE, chain = onChain(null), server = new FakeServer(), hold } = options;
  const wallet = fakeWallet({ account });
  server.session = { ...server.session, account };
  server.matches[MATCH] = view;
  await showApp({ path: `/play/${MATCH}`, server, chain, wallet, hold });
  await until(() => document.querySelector(".staked, .ready"));
  return { server, chain, sent: wallet.sent };
}

const decoded = async (fn: string, hex: unknown): Promise<unknown> =>
  (await realDriver("phase1")).decodeInputFn(fn, Uint8Array.from(Buffer.from(String(hex).slice(2), "hex")));
const bytes = (hex: string): number[] => [...Buffer.from(hex, "hex")];

describe("the ready-check", () => {
  it("shows the stake and the ten seconds, and sends the answer", async () => {
    const view = matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 9_500 });
    const { server } = await open(view);
    await server.push("match.ready_check", { matchId: MATCH, deadline: Date.now() + 9_500, stakeLux: "1000000000", time: "3+0" });
    expect(text(document.querySelector(".countdown"))).toMatch(/^(?:10|9)$/);
    expect(text(document.querySelector(".ready"))).toContain("3+0, 1 $DUSK entry each.");
    await click(button("I’m ready"));
    expect(server.sent("match.ready_check")).toEqual([{ matchId: MATCH, ready: true }]);
    await server.push("match.state", { ...view, ready: { white: true, black: false } });
    expect(text()).toContain("Waiting for Guest 2000");
    expect(sessionStorage.getItem(`duskchess.agreed.${MATCH}`)).toBe("1000000000");
  });

  it("counts from sixty seconds, and never shows more", async () => {
    await open(matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 59_500, readyStakeLux: "1000000000" }));
    expect(Number(text(document.querySelector(".countdown")))).toBeGreaterThan(55);
    await cleanUp();
    await open(matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 90_000, readyStakeLux: "1000000000" }));
    expect(text(document.querySelector(".countdown"))).toBe("60");
  });

  it("still shows the stake after a reload, and remembers what was agreed", async () => {
    // A new page gets the state of the game, but not the message that began the ready-check.
    const view = matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 9_500, readyStakeLux: "2000000000" });
    const { server } = await open(view);
    expect(text(document.querySelector(".ready"))).toContain("3+0, 2 $DUSK entry each.");
    await click(button("I’m ready"));
    expect(server.sent("match.ready_check")).toEqual([{ matchId: MATCH, ready: true }]);
    expect(sessionStorage.getItem(`duskchess.agreed.${MATCH}`)).toBe("2000000000");
    // So a different stake is refused afterwards.
    await server.push("match.state", staked({}, { stakeLux: "1000000000" }));
    await until(() => text().includes("The entry isn’t the one you agreed to."));
  });

  it("lets nobody agree to a stake that isn't known", async () => {
    const { server } = await open(matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 9_500 }));
    expect(button("I’m ready").disabled).toBe(true);
    expect(button("Not now").disabled).toBe(false);
    expect(text(document.querySelector(".ready"))).toContain("Loading the entry amount…");
    await click(button("I’m ready"));
    expect(server.sent("match.ready_check")).toEqual([]);
    await server.push("match.ready_check", { matchId: MATCH, deadline: Date.now() + 9_000, stakeLux: "1000000000", time: "3+0" });
    expect(button("I’m ready").disabled).toBe(false);
  });

  it("lets someone say no", async () => {
    const { server } = await open(matchView({ kind: "STAKED", phase: "READY_CHECK", readyDeadline: Date.now() + 9_500 }));
    await click(button("Not now"));
    expect(server.sent("match.ready_check")).toEqual([{ matchId: MATCH, ready: false }]);
  });
});

describe("the first deposit", () => {
  it("derives the match ID itself, then asks the wallet for exactly that match", async () => {
    sessionStorage.setItem(`duskchess.agreed.${MATCH}`, "1000000000");
    const { server, sent } = await open(staked());
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    expect(text()).toContain("Players, entry and match checked by your browser.");
    await click(button("Deposit 1 $DUSK"));
    await until(() => sent.length === 1);
    expect(sent[0]).toMatchObject({
      expected: { chainId: "dusk:2", account: WHITE },
      params: { fnName: "create_match", contractId: `0x${CONTRACT}`, deposit: "1000000000", privacy: "public", gas: { limit: "30000000", price: "1" } },
    });
    expect(await decoded("create_match", sent[0]?.params.fnArgs)).toEqual({ salt: bytes(SALT), opponent: BLACK, creator_side: "White", stake_lux: 1_000_000_000 });
    await until(() => server.sent("match.escrow_tx").length === 1);
    expect(server.sent("match.escrow_tx")).toEqual([{ matchId: MATCH, fn: "create_match", submission: "sent", txHash: TX_HASH }]);
  });

  it.each<[string, Partial<EscrowView>, RegExp]>([
    ["a match ID that isn't derived from these players", { escrowMatchId: "44".repeat(32) }, /match details don’t add up/],
    ["a match ID one bit off", { escrowMatchId: GOLDEN_MATCH_ID.replace(/0$/, "1") }, /match details don’t add up/],
    ["another salt", { salt: "34".repeat(32) }, /match details don’t add up/],
    ["an account that isn't one", { opponentAccount: "nobody" }, /match details don’t add up/],
    ["your own account as the opponent", { opponentAccount: WHITE }, /match details don’t add up/],
  ])("refuses %s before the wallet hears of it", async (_, change, why) => {
    const { server, sent } = await open(staked({}, change));
    await until(() => text().includes("Don’t deposit into this match"));
    expect(text()).toMatch(why);
    expect([...document.querySelectorAll("button")].filter((b) => /^Deposit/.test(b.textContent ?? ""))).toHaveLength(0);
    await settle();
    expect(sent).toHaveLength(0);
    expect(server.sent("match.escrow_tx")).toEqual([]);
  });

  it("refuses a contract that this build doesn't know", async () => {
    const { sent } = await open(staked({}, { contractId: "ab".repeat(32) }));
    expect(text(document.querySelector(".staked .notice.danger"))).toBe("We couldn’t verify this match.Don’t deposit. Reload the page.");
    expect(hasButton("Deposit 1 $DUSK")).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("doesn't claim to have checked the entry in a tab that never heard what was agreed", async () => {
    await open(staked());
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    expect(text()).toContain("Players and match checked by your browser. Make sure that 1 $DUSK is the entry you agreed to.");
    expect(text()).not.toContain("Players, entry and match");
  });

  it("refuses another stake than the one agreed in the ready-check", async () => {
    sessionStorage.setItem(`duskchess.agreed.${MATCH}`, "1000000000");
    const { sent } = await open(staked({}, { stakeLux: "2000000000" }));
    await until(() => text().includes("The entry isn’t the one you agreed to."));
    expect(sent).toHaveLength(0);
  });

  it("takes the button away if the terms change after the first check", async () => {
    const { server, sent } = await open(staked());
    await until(() => hasButton("Deposit 1 $DUSK"));
    await server.push("match.state", staked({}, { escrowMatchId: "44".repeat(32) }));
    await until(() => text().includes("Don’t deposit into this match"));
    expect(hasButton("Deposit 1 $DUSK")).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("asks nothing from a wallet on another account", async () => {
    const server = new FakeServer();
    server.session = { ...server.session, account: OUTSIDER };
    server.matches[MATCH] = staked();
    const wallet = fakeWallet();
    await showApp({ path: `/play/${MATCH}`, server, chain: onChain(null), wallet });
    await until(() => text().includes("Connect the account you signed in with"));
    expect(hasButton("Deposit 1 $DUSK")).toBe(false);
  });

  it("tells the server when the person says no in the wallet", async () => {
    const wallet = fakeWallet({
      onSend: () => {
        throw Object.assign(new Error("no"), { code: 4001 });
      },
    });
    const server = new FakeServer();
    server.session = { ...server.session, account: WHITE };
    server.matches[MATCH] = staked();
    await showApp({ path: `/play/${MATCH}`, server, chain: onChain(null), wallet });
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    await click(button("Deposit 1 $DUSK"));
    await until(() => server.sent("match.escrow_tx").length === 1);
    expect(server.sent("match.escrow_tx")).toEqual([{ matchId: MATCH, fn: "create_match", submission: "not_sent", txHash: null }]);
    expect(text()).toContain("You declined the request. Nothing was sent.");
  });
});

describe("the second deposit", () => {
  const view = () => staked({ you: "black" }, { opponentAccount: WHITE, state: "AWAITING_JOIN" });

  it("is offered once the chain shows the first one with the same terms", async () => {
    const { server, sent } = await open(view(), { account: BLACK, chain: onChain(CREATED, { height: 1_000 }) });
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    await click(button("Deposit 1 $DUSK"));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "join_match", fnArgs: `0x${GOLDEN_MATCH_ID}`, deposit: "1000000000" });
    await until(() => server.sent("match.escrow_tx").length === 1);
    expect(server.sent("match.escrow_tx")[0]).toMatchObject({ fn: "join_match", submission: "sent" });
  });

  it.each([
    ["has another stake", { ...CREATED, stake_lux: 2_000_000_000 }],
    ["names another opponent", { ...CREATED, black: OUTSIDER }],
    ["has the colours the other way round", { ...CREATED, white: BLACK, black: WHITE, creator_side: "Black" }],
  ])("isn't offered when the match on chain %s", async (_, match) => {
    const { sent } = await open(view(), { account: BLACK, chain: onChain(match) });
    await until(() => text().includes("Don’t deposit into this match"));
    expect(text()).toContain("The match details don’t add up. Don’t deposit.");
    expect(sent).toHaveLength(0);
  });

  it("waits without an alarm while the first one isn't there yet, and is offered as soon as it is", async () => {
    const chain = onChain(null, { height: 1_000 });
    const { sent } = await open(view(), { account: BLACK, chain });
    await until(() => text().includes("Waiting for opponent’s deposit"));
    expect(text(document.querySelector(".staked .notice.neutral"))).toBe("Waiting for opponent’s depositYour opponent’s deposit is still confirming. Wait a moment.");
    expect(document.querySelector(".staked .notice.danger")).toBeNull();
    expect(text()).not.toContain("Don’t deposit");
    expect(hasButton("Deposit 1 $DUSK")).toBe(false);
    chain.escrows[CONTRACT]!.matches = { [GOLDEN_MATCH_ID]: record(CREATED) };
    chain.height = 1_001;
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    expect(sent).toHaveLength(0);
  });

  it("is refused while the contract can't be read, because then nothing vouches for the match", async () => {
    const { sent } = await open(view(), { account: BLACK, chain: onChain(CREATED, { height: 1_000, contractDown: true }) });
    await until(() => text().includes("We couldn’t verify this match. Don’t deposit. Reload the page."));
    expect(hasButton("Deposit 1 $DUSK")).toBe(false);
    expect(text(document.querySelector(".staked .notice.danger"))).not.toMatch(/contract/i);
    expect(sent).toHaveLength(0);
  });
});

describe("the funding proof", () => {
  const join = { id: TX_HASH, err: null, tx: { callData: { contractId: CONTRACT, fnName: "join_match", data: GOLDEN_MATCH_ID } } };
  const receipt = { blockHeight: 1_000, err: null, callData: join.tx.callData };
  const live = staked({ phase: "LIVE" }, { state: "FUNDED" });

  it("comes from this browser's own reads of the chain", async () => {
    await open(live, { chain: onChain({}, { transactions: () => [join], receipts: { [TX_HASH]: receipt }, finalized: 1_005 }) });
    await until(() => text(document.querySelector(".staked")).includes("Deposits confirmed"));
  });

  it.each([
    ["isn't in a block", {}, 1_005, "Confirming"],
    ["isn't final", { [TX_HASH]: receipt }, 999, "Confirming"],
    ["failed", { [TX_HASH]: { ...receipt, err: "Panic: JoinClosed" } }, 1_005, "Not confirmed"],
    ["joined another match", { [TX_HASH]: { ...receipt, callData: { ...receipt.callData, data: GAME_HASH } } }, 1_005, "Not confirmed"],
  ])("is withheld while the join %s, whatever the server says", async (_, receipts, finalized, badge) => {
    await open(live, { chain: onChain({}, { transactions: () => [join], receipts, finalized }) });
    await until(() => text(document.querySelector(".proof")).includes(badge));
    if (badge === "Not confirmed") expect(text(document.querySelector(".proof"))).toContain("We couldn’t confirm both entries, so the prize may not be paid.");
    expect(text()).not.toContain("Deposits confirmed");
    expect(text()).not.toContain("Deposits final");
  });
});

describe("after a staked game", () => {
  const game = finished({ chainId: 2, contractId: CONTRACT, matchId: GOLDEN_MATCH_ID });
  const gameHash = game.view.end!.gameHash;
  const hashBytes = bytes(gameHash);
  const settlement = (change: Partial<NonNullable<EscrowView["settlement"]>> = {}) => ({
    step: "HOLD" as const,
    outcome: null,
    gameHash,
    verifySignature: null,
    settleSignature: null,
    ...change,
  });
  const ended = (change: Partial<EscrowView> = {}): MatchView => ({ ...game.view, kind: "STAKED", escrow: { ...ESCROW, state: "FUNDED", ...change } });
  const show = async (view: MatchView, match: Record<string, unknown>, account = WHITE) => {
    const server = new FakeServer();
    server.records[MATCH] = game.reply;
    return open(view, { chain: onChain(match), server, account });
  };

  const card = (): [string, string] => [document.querySelector(".outcome")!.className, text(document.querySelector(".outcome"))];
  const steps = (): string[] => [...document.querySelectorAll('[aria-label="Payout"] li')].map((li) => li.className);
  const line = (): string => text(document.querySelector(".progress-line"));

  it("shows the winner what they won, and the loser what they lost and to whom", async () => {
    await show(ended({ settlement: settlement() }), {});
    expect(card()).toEqual(["outcome won", "You won by checkmate+2 $DUSK"]);
    expect(text(document.querySelector(".player.winner"))).toContain("Guest 1000 (you)Winner");
    expect(text()).not.toContain("entry each");
    await cleanUp();
    await show({ ...ended({ settlement: settlement(), opponentAccount: WHITE }), you: "black" }, {}, BLACK);
    expect(card()).toEqual(["outcome lost", "You lost by checkmate−1 $DUSKGuest 1000 won the 2 $DUSK prize"]);
    expect(text(document.querySelector(".player.winner"))).toContain("Guest 1000");
    expect(text()).not.toContain("entry each");
  });

  it.each([
    ["a draw", { result: 3 as const, termination: 9 }, {}, "Draw by agreement1 $DUSK refunded"],
    ["a game without a first move", { result: 4 as const, termination: 12 }, {}, "Match void because the first move wasn’t made in 60 seconds1 $DUSK refunded"],
    ["a win that was voided", { result: 1 as const, termination: 1 }, { outcome: "Void" as const }, "Match void after a fair-play review1 $DUSK refundedOn the board, Guest 1000 won by checkmate."],
    ["a payout that ran out of time", { result: 1 as const, termination: 1 }, { step: "EXPIRED" as const }, "Match void because the payout ran out of time1 $DUSK refundedOn the board, Guest 1000 won by checkmate."],
  ])("shows both players that %s gives the stakes back", async (_, end, change, said) => {
    await show({ ...ended({ settlement: settlement(change) }), end: { ...end, gameHash } }, {});
    expect(card()).toEqual(["outcome even", said]);
    expect(document.querySelector(".player.winner")).toBeNull();
  });

  it.each([
    [null, ["active", "todo", "todo"], "Checking game (~1 min)"],
    ["SIGN_VERIFY", ["active", "todo", "todo"], "Checking game (~1 min)"],
    ["SUBMIT_VERIFY", ["active", "todo", "todo"], "Checking game (~1 min)"],
    ["HOLD", ["active", "todo", "todo"], "Checking game (~1 min)"],
    ["SIGN_SETTLE", ["done", "active", "todo"], "Confirming result"],
    ["SUBMIT_SETTLE", ["done", "active", "todo"], "Confirming result"],
    ["PAYOUT", ["done", "done", "active"], "Sending 2 $DUSK to Guest 1000"],
    ["DONE", ["done", "done", "done"], "2 $DUSK sent to Guest 1000"],
  ] as const)("shows the way to the payout at %s", async (step, marks, said) => {
    await show(ended({ settlement: step && settlement({ step, outcome: step === "PAYOUT" || step === "DONE" ? "WhiteWin" : null }) }), {});
    expect(steps()).toEqual(marks);
    expect([...document.querySelectorAll('[aria-label="Payout"] .step-name')].map(text)).toEqual(["Fair-play check", "Result", "Paid out"]);
    expect(line()).toBe(said);
    expect(document.querySelectorAll('[aria-label="Payout"] [aria-current="step"]')).toHaveLength(step === "DONE" ? 0 : 1);
  });

  it("says that a check takes longer once it clearly does", async () => {
    await open(ended({ settlement: settlement() }), { chain: onChain({ state: "Verification", verification_at: 1_010, game_hash: hashBytes }, { height: 1_040 }) });
    await until(() => line().startsWith("Still checking."));
  });

  it("tucks the wallet's way out away while the payout runs by itself", async () => {
    const owed = { state: "Settled", resolution: "WhiteWin", white_lux: 2_000_000_000, black_lux: 0, game_hash: hashBytes };
    await show(ended({ settlement: settlement({ step: "PAYOUT", outcome: "WhiteWin" }) }), owed);
    await until(() => hasButton("Claim 2 $DUSK"));
    const drawer = button("Claim 2 $DUSK").closest("details")!;
    expect(drawer.open).toBe(false);
    expect(text(drawer.querySelector("summary"))).toBe("Taking too long? Submit from your wallet");
    await cleanUp();
    await show(ended({ settlement: settlement({ step: "EXPIRED" }) }), { state: "Expired", game_hash: hashBytes });
    await until(() => hasButton("Claim 1 $DUSK"));
    expect(button("Claim 1 $DUSK").closest("details")).toBeNull();
    expect(document.querySelector('[aria-label="Payout"]')).toBeNull();
  });

  it("keeps the proof in a closed drawer, with a name for everything in it", async () => {
    await show(ended({ settlement: settlement() }), { state: "Verification", verification_at: 1_010, game_hash: hashBytes });
    const drawer = document.querySelector<HTMLDetailsElement>("details.verified")!;
    await until(() => text(drawer.querySelector("summary")) === "Verified");
    expect(drawer.open).toBe(false);
    expect(drawer.className).toBe("verified success");
    expect(text(drawer)).toContain("Every move and clock was replayed in your browser and matched.");
    expect([...drawer.querySelectorAll("dl > div")].map((row) => [text(row.querySelector("dt")), row.querySelector("code")?.title])).toEqual([
      ["Game hash", gameHash],
      ["Match ID", GOLDEN_MATCH_ID],
      ["Contract", CONTRACT],
      ["Opponent", BLACK],
    ]);
    // No hex string stands anywhere else on the page.
    expect([...document.querySelectorAll("main code")].every((code) => drawer.contains(code))).toBe(true);
    expect(hasButton("Download raw record (.bin)")).toBe(true);
  });

  it("proves that the record matches the hash on chain", async () => {
    await show(ended({ settlement: settlement() }), { state: "Verification", verification_at: 1_010, game_hash: hashBytes });
    await until(() => text().includes("Record matches the hash on chain"));
    expect(text(document.querySelector(".staked"))).toContain("Checking game (~1 min)");
  });

  it("warns when the chain holds another hash, and marks local-only checks until a hash is on chain", async () => {
    await show(ended({ settlement: settlement() }), { state: "Verification", verification_at: 1_010, game_hash: bytes(GAME_HASH) });
    await until(() => text().includes("Record differs from the hash on chain"));
    expect(document.querySelector("details.verified")?.className).toBe("verified danger");
    expect(text(document.querySelector("details.verified summary"))).toBe("Not verified");
    await cleanUp();
    await show(ended({ settlement: settlement() }), {});
    await until(() => text().includes("Its hash isn’t on chain yet"));
    expect(document.querySelector("details.verified")?.className).toBe("verified neutral");
    expect(document.querySelector(".verified-body .badge")?.className).toBe("badge neutral");
    expect(text(document.querySelector("details.verified summary"))).toBe("Checked locally");
    expect(text()).not.toContain("Record matches");
    await cleanUp();
    await open(ended({ settlement: settlement() }), {
      chain: onChain({}, { contractDown: true }),
      server: Object.assign(new FakeServer(), { records: { [MATCH]: game.reply } }),
    });
    await until(() => text().includes("The chain can’t be read right now"));
    expect(document.querySelector("details.verified")?.className).toBe("verified warning");
    expect(document.querySelector(".verified-body .badge")?.className).toBe("badge warning");
    expect(text(document.querySelector("details.verified summary"))).toBe("Checked locally");
  });

  describe("while the chain hasn't answered about the hash yet", () => {
    const drawer = (): HTMLElement => document.querySelector<HTMLElement>("details.verified")!;
    const pill = (): string => text(drawer().querySelector("summary"));
    /** The game with its record, over a chain that answers about the match only once released. Notes every pill that is shown. */
    const pending = async (chain: FakeChain) => {
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const shown = new Set<string>();
      const look = (): void => void (drawer() && shown.add(`${pill()} ${drawer().className.replace("verified ", "")}`));
      const observer = new MutationObserver(look);
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      const server = Object.assign(new FakeServer(), { records: { [MATCH]: game.reply } });
      await open(ended({ settlement: settlement() }), { chain, server, hold: (url) => (url.pathname.endsWith("/get_match") ? gate : undefined) });
      // The browser is done with its own part, so only the chain is missing.
      await until(() => text(drawer()).includes("Every move and clock was replayed"));
      await settle();
      expect([pill(), drawer().className]).toEqual(["Checking…", "verified neutral"]);
      expect(text(drawer())).toContain("Comparing it with the hash on chain…");
      expect(text()).not.toMatch(/Checked locally|isn’t on chain yet|can’t be read right now/);
      return {
        /** Lets the chain answer, and gives every pill that was shown from the first moment on. */
        answer: async (badge: string): Promise<string[]> => {
          await act(async () => release());
          await until(() => text(drawer()).includes(badge));
          await settle();
          observer.disconnect();
          return [...shown];
        },
      };
    };

    it("goes from Checking to Verified, and says nothing else on the way", async () => {
      const { answer } = await pending(onChain({ state: "Verification", verification_at: 1_010, game_hash: hashBytes }));
      expect(await answer("Record matches the hash on chain")).toEqual(["Checking… neutral", "Verified success"]);
    });

    it("says that it was checked locally once the chain has no hash, and keeps saying so while it looks again", async () => {
      const chain = onChain({});
      const { answer } = await pending(chain);
      expect(await answer("Its hash isn’t on chain yet")).toEqual(["Checking… neutral", "Checked locally neutral"]);
      const shown = new Set<string>();
      const observer = new MutationObserver(() => void shown.add(pill()));
      observer.observe(drawer(), { subtree: true, childList: true, characterData: true, attributes: true });
      const reads = (): number => chain.requests.filter((url) => url.pathname.endsWith("/get_match")).length;
      const before = reads();
      chain.height = 1_011;
      await pollNow();
      await until(() => reads() > before);
      await settle();
      expect([pill(), ...shown].filter((each) => each !== "Checked locally")).toEqual([]);
      // The hash arrives with a later block.
      chain.escrows[CONTRACT]!.matches = { [GOLDEN_MATCH_ID]: record({ state: "Verification", verification_at: 1_012, game_hash: hashBytes }) };
      chain.height = 1_012;
      await pollNow();
      await until(() => pill() === "Verified");
      observer.disconnect();
      expect(shown.has("Checking…")).toBe(false);
    });

    it("says so with a warning when the chain can't be read", async () => {
      const { answer } = await pending(onChain({}, { contractDown: true }));
      expect(await answer("The chain can’t be read right now")).toEqual(["Checking… neutral", "Checked locally warning"]);
    });

    it("reports an error instead of claiming absent hash for an unregistered contract", async () => {
      const otherContract = "ff".repeat(32);
      const otherGame = finished({ chainId: 2, contractId: otherContract, matchId: GOLDEN_MATCH_ID });
      const unknown: MatchView = { ...otherGame.view, kind: "STAKED", escrow: { ...ESCROW, contractId: otherContract, settlement: settlement() } };
      await open(unknown, {
        chain: onChain({}),
        server: Object.assign(new FakeServer(), { records: { [MATCH]: otherGame.reply } }),
      });
      await until(() => text().includes("The chain can’t be read right now"));
      expect(drawer().className).toBe("verified warning");
      expect(pill()).toBe("Checked locally");
      expect(text()).not.toContain("isn’t on chain yet");
    });

    it("starts over for another match, and takes no hash from the one before", async () => {
      const first = finished({ chainId: 2, contractId: CONTRACT, matchId: GOLDEN_MATCH_ID });
      const other = "ab".repeat(32);
      const seen: ReturnType<typeof useHashOnChain>[] = [];
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      const Probe = ({ view }: { view: MatchView }) => {
        seen.push(useHashOnChain(view));
        return null;
      };
      const chain = onChain({ state: "Verification", game_hash: hashBytes });
      const overrides = { registry: REGISTRY, wallet: fakeWallet().wallet, fetch: await heldFetch(chain, (url) => (held && url.pathname.endsWith("/get_match") ? gate : undefined)) };
      const view = (escrowMatchId: string): MatchView => ({ ...first.view, kind: "STAKED", escrow: { ...ESCROW, escrowMatchId } });
      let change = (_: string): void => {};
      const Page = () => {
        const [id, setId] = useState(GOLDEN_MATCH_ID);
        change = setId;
        return <Probe view={view(id)} />;
      };
      await render(<ChainProvider overrides={overrides}><Page /></ChainProvider>);
      expect(seen[0]).toEqual({ hash: null, error: null, loading: true });
      await until(() => seen.at(-1)?.hash === gameHash);
      expect(seen.at(-1)).toEqual({ hash: gameHash, error: null, loading: false });
      held = true;
      const from = seen.length;
      await act(async () => change(other));
      await settle();
      expect(new Set(seen.slice(from).map((each) => JSON.stringify(each)))).toEqual(new Set([JSON.stringify({ hash: null, error: null, loading: true })]));
      await act(async () => release());
      await until(() => seen.at(-1)?.loading === false);
      expect(seen.at(-1)).toEqual({ hash: null, error: null, loading: false });
    });
  });

  it("refuses a record whose time control disagrees with the game view", () => {
    expect(checkRecord(game.reply, ended({ settlement: settlement() }))).toMatchObject({ ok: true });
    expect(checkRecord(game.reply, { ...ended({ settlement: settlement() }), time: "5+0" })).toMatchObject({
      ok: false,
      why: "The record has another time control than the game you played.",
    });
  });

  it("lets a player submit the signed result without the server", async () => {
    const { sent } = await show(ended({ settlement: settlement({ step: "SUBMIT_SETTLE", outcome: "WhiteWin", settleSignature: SIGNATURE }) }), {
      state: "Verification",
      verification_at: 1_010,
      game_hash: hashBytes,
    });
    await until(() => hasButton("Submit it yourself") && !button("Submit it yourself").disabled);
    await click(button("Submit it yourself"));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "settle" });
    expect(sent[0]?.params).not.toHaveProperty("deposit");
    expect(await decoded("settle", sent[0]?.params.fnArgs)).toEqual({ match_id: bytes(GOLDEN_MATCH_ID), outcome: "WhiteWin", game_hash: hashBytes, signature: SIGNATURE });
  });

  it("lets a player commit the hash when only that is signed", async () => {
    const { sent } = await show(ended({ settlement: settlement({ step: "SUBMIT_VERIFY", verifySignature: SIGNATURE }) }), {});
    await until(() => hasButton("Submit it yourself") && !button("Submit it yourself").disabled);
    await click(button("Submit it yourself"));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "begin_verification" });
  });

  it("pays the winner with one click", async () => {
    const { sent } = await show(ended({ settlement: settlement({ step: "PAYOUT", outcome: "WhiteWin" }) }), {
      state: "Settled",
      resolution: "WhiteWin",
      white_lux: 2_000_000_000,
      black_lux: 0,
      game_hash: hashBytes,
    });
    await until(() => hasButton("Claim 2 $DUSK") && !button("Claim 2 $DUSK").disabled);
    await click(button("Claim 2 $DUSK"));
    await until(() => sent.length === 1);
    expect(sent[0]?.params).toMatchObject({ fnName: "claim", fnArgs: `0x${GOLDEN_MATCH_ID}` });
  });

  it("says that a voided game gives both stakes back", async () => {
    await show(ended({ settlement: settlement({ step: "PAYOUT", outcome: "Void" }) }), { state: "Void", resolution: "Void", game_hash: hashBytes });
    await until(() => text().includes("This game was voided after review"));
    await until(() => hasButton("Claim 1 $DUSK"));
  });

  it("takes one report", async () => {
    const { server } = await show(ended({ settlement: settlement() }), {});
    await click(button("Report"));
    await until(() => text().includes("Reported."));
    expect(server.reports).toEqual([MATCH]);
  });

  it("never offers to submit a result that the board didn't show", () => {
    const offer = (change: Partial<NonNullable<EscrowView["settlement"]>>) =>
      selfService({
        view: ended({ settlement: settlement({ settleSignature: SIGNATURE, ...change }) }) as MatchView & { escrow: EscrowView },
        match: record({}),
        account: WHITE,
        height: 1_010n,
      });
    expect(offer({ outcome: "WhiteWin" })?.action.fn).toBe("settle");
    expect(offer({ outcome: "Void" })?.action.fn).toBe("settle");
    expect(offer({ outcome: "BlackWin" })).toBeNull();
    expect(offer({ outcome: "WhiteWin", gameHash: GAME_HASH })).toBeNull();
  });

  it("opens the refund at the deadline, whatever the server says", () => {
    const at = (height: bigint) =>
      selfService({ view: ended() as MatchView & { escrow: EscrowView }, match: record({}), account: WHITE, height });
    expect(at(1_059n)).toBeNull();
    expect(at(1_060n)).toMatchObject({ action: { fn: "expire" }, label: "Close match" });
  });
});

describe("a deposit that is on its way", () => {
  const params = { contractId: CONTRACT, fnName: "create_match", data: "" };
  const depositButtons = (): number => [...document.querySelectorAll("button")].filter((b) => /^Deposit|^Check your wallet/.test(b.textContent ?? "")).length;
  const line = (): string => text(document.querySelector(".progress-line"));
  const steps = (): string[] => [...document.querySelectorAll('[aria-label="Deposits"] li')].map((li) => `${text(li.querySelector(".step-name"))}: ${li.className}`);
  /** Notes every moment at which the page asks for the money again. */
  const watch = (): { asked: number } => {
    const seen = { asked: 0 };
    new MutationObserver(() => void (seen.asked += depositButtons())).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    return seen;
  };
  const pay = async (chain = onChain(null), server = new FakeServer()) => {
    const opened = await open(staked(), { chain, server });
    await until(() => hasButton("Deposit 1 $DUSK") && !button("Deposit 1 $DUSK").disabled);
    await click(button("Deposit 1 $DUSK"));
    await until(() => opened.sent.length === 1 && depositButtons() === 0);
    return { ...opened, seen: watch() };
  };
  const receiptOf = async (sent: { params: Record<string, unknown> }[], change: object = {}) => ({
    blockHeight: 1_010,
    err: null,
    callData: { ...params, data: String(sent[0]!.params.fnArgs).slice(2) },
    ...change,
  });

  it("starts with three steps, and your own first when you create the match", async () => {
    await open(staked());
    expect(steps()).toEqual(["Your deposit: active", "Opponent deposit: todo", "Play: todo"]);
    expect(line()).toBe("You go first. Guest 2000 deposits right after you.");
    await cleanUp();
    await open(staked({ you: "black" }, { opponentAccount: WHITE }), { account: BLACK });
    expect(steps()).toEqual(["Opponent deposit: active", "Your deposit: todo", "Play: todo"]);
    expect(line()).toBe("Guest 1000 deposits first. You’re next.");
    expect(depositButtons()).toBe(0);
  });

  it("never asks again from sent to final, however late the server is", async () => {
    const chain = onChain(null);
    const { server, sent, seen } = await pay(chain);
    expect(line()).toBe("Deposit sent — confirming (about 30 seconds).");
    expect(document.querySelector(".tx")).toBeNull();
    // It lands, and the server still says that it waits for this deposit.
    chain.receipts = { [TX_HASH]: await receiptOf(sent) };
    chain.finalized = 1_010;
    chain.escrows[CONTRACT]!.matches = { [GOLDEN_MATCH_ID]: record(CREATED) };
    await server.push("match.state", staked());
    await until(() => line() === "Deposit confirmed — waiting for opponent…", "the deposit is final");
    expect(steps()).toEqual(["Your deposit: done", "Opponent deposit: active", "Play: todo"]);
    await server.push("match.state", staked({ opponentOnline: false }));
    await settle();
    await server.push("match.state", staked({}, { state: "AWAITING_JOIN" }));
    expect(line()).toBe("Deposit confirmed — waiting for opponent…");
    await server.push("match.state", staked({}, { state: "FUNDED" }));
    expect(line()).toBe("Both deposits confirmed — starting game…");
    expect(steps()).toEqual(["Your deposit: done", "Opponent deposit: done", "Play: active"]);
    expect(seen.asked).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("still knows after leaving the page and after a reload", async () => {
    const { server, seen } = await pay();
    await act(async () => navigate({ name: "practice" }));
    await act(async () => navigate({ name: "play", matchId: MATCH }));
    await until(() => document.querySelector(".staked"));
    expect(line()).toContain("Deposit sent — confirming");
    expect(seen.asked).toBe(0);
    const kept = { ...sessionStorage };
    await cleanUp();
    Object.assign(sessionStorage, kept);
    const again = await open(staked(), { server: new FakeServer() });
    await settle();
    expect(line()).toContain("Deposit sent — confirming");
    expect(depositButtons()).toBe(0);
    expect(again.sent).toHaveLength(0);
    expect(server.sent("match.escrow_tx")).toHaveLength(1);
  });

  it("sees a deposit on the chain that this browser knows nothing about", async () => {
    await open(staked(), { chain: onChain(CREATED, { height: 1_000 }) });
    await until(() => line() === "Deposit received — confirming…");
    expect(depositButtons()).toBe(0);
  });

  it("asks again only when the money didn't leave", async () => {
    const chain = onChain(null);
    const { sent } = await pay(chain);
    chain.receipts = { [TX_HASH]: await receiptOf(sent, { err: "Panic: Paused" }) };
    chain.finalized = 1_010;
    await until(() => hasButton("Deposit 1 $DUSK"), "the failed deposit can be tried again");
    expect(text(document.querySelector(".tx"))).toContain("Failed");
  });

  it("finds out after a reload that the deposit failed", async () => {
    sessionStorage.setItem(`duskchess.deposit.${GOLDEN_MATCH_ID}.create_match`, JSON.stringify({ stage: "sent", hash: TX_HASH }));
    await open(staked(), { chain: onChain(null, { receipts: { [TX_HASH]: { blockHeight: 1_000, err: "Panic: Paused", callData: params } }, finalized: 1_005 }) });
    await until(() => hasButton("Deposit 1 $DUSK"));
  });
});

describe("a private table, which goes straight to the deposits", () => {
  const join = async (stakeLux: string, view: MatchView) => {
    const server = new FakeServer();
    server.session = { ...server.session, account: WHITE };
    server.invites[CODE] = invite({ kind: "STAKED", stakeLux: "1000000000" });
    server.lobby.seeks = [];
    const wallet = fakeWallet();
    // The match comes before the answer to the click, which is the order that matters.
    server.answers["seek.join"] = () => {
      server.matches[MATCH] = view;
      return {};
    };
    await showApp({ path: `/join/${CODE}`, server, chain: onChain(null), wallet });
    await until(() => hasButton("Join · 1 $DUSK") && !button("Join · 1 $DUSK").disabled);
    expect(text(document.querySelector(".terms"))).toContain("1 $DUSK entry each · 2 $DUSK prize");
    await click(button("Join · 1 $DUSK"));
    await server.push("match.state", view);
    await until(() => document.querySelector(".staked"));
    return { server, wallet, stakeLux };
  };

  it("takes the click on Join as the yes to that stake", async () => {
    await join("1000000000", staked());
    await until(() => hasButton("Deposit 1 $DUSK"));
    expect(document.querySelector(".ready")).toBeNull();
    expect(sessionStorage.getItem(`duskchess.agreed.${MATCH}`)).toBe("1000000000");
    expect(sessionStorage.getItem("duskchess.agreed.pending")).toBe("[]");
  });

  it("refuses another stake than the invite named", async () => {
    const { wallet } = await join("1000000000", staked({}, { stakeLux: "2000000000" }));
    await until(() => text().includes("The entry isn’t the one you agreed to."));
    expect(wallet.sent).toHaveLength(0);
  });

  it("forgets a yes that led nowhere, and keeps the one that still stands", async () => {
    const view = staked({}, { stakeLux: "1000000000" });
    await agreeTo("1000000000", async () => {});
    await expect(agreeTo("2000000000", async () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect(agreedFor(view)).toBe("1000000000");
    expect(agreedFor(staked({ matchId: uuid(5) }))).toBeNull();
    await agreeTo("0", async () => {});
    expect(sessionStorage.getItem("duskchess.agreed.pending")).toBe("[]");
  });
});

it("gives the creator their stake back when the opponent never paid", async () => {
  const { sent } = await open(staked({ phase: "ABORTED" }, { state: "ABANDONED" }), { chain: onChain(CREATED, { height: 1_000 }) });
  await until(() => hasButton("Cancel & refund") && !button("Cancel & refund").disabled);
  await click(button("Cancel & refund"));
  await until(() => sent.length === 1);
  expect(sent[0]?.params).toMatchObject({ fnName: "cancel_match", fnArgs: `0x${GOLDEN_MATCH_ID}` });
});

describe("wallet sign-in", () => {
  it("passes the challenge on unchanged, pins account and chain, and sends back what was signed", async () => {
    const asked: [Record<string, string>, unknown][] = [];
    const wallet = fakeWallet({
      onAuth: (params, expected) => {
        asked.push([params, expected]);
        return { account: WHITE, message: "the signed text", signature: "ab".repeat(48), chainId: "dusk:2" };
      },
    });
    const server = new FakeServer();
    server.invites[CODE] = invite({ kind: "STAKED", stakeLux: "1000000000" });
    await showApp({ path: `/join/${CODE}`, server, wallet });
    await until(() => hasButton("Sign in with your wallet") && !button("Sign in with your wallet").disabled);
    expect(hasButton("Join · 1 $DUSK")).toBe(false);
    await click(button("Sign in with your wallet"));
    await until(() => hasButton("Join · 1 $DUSK"));
    expect(asked[0]?.[0]).toMatchObject({
      domain: "localhost:3000",
      uri: "http://localhost:3000",
      nonce: "nonce-1",
      statement: "Sign in to Dusk.Chess (testnet). This moves no funds.",
      issuedAt: "2026-12-31T00:00:00.000Z",
      expiresAt: "2026-12-31T00:05:00.000Z",
    });
    expect(asked[0]?.[1]).toMatchObject({ chainId: "dusk:2", account: WHITE });
    expect(server.logins).toEqual([{ account: WHITE, message: "the signed text", signature: "ab".repeat(48) }]);
    // The server closed the guest's socket. The page is back on a new one, still signed in.
    await until(() => !button("Join · 1 $DUSK").disabled);
    expect(server.sockets).toHaveLength(2);
    expect(wallet.sent).toHaveLength(0);
  });

  it("sends nothing to the server when the wallet signed with another account", async () => {
    const wallet = fakeWallet({ onAuth: () => ({ account: BLACK, message: "x", signature: "ab".repeat(48) }) });
    const server = new FakeServer();
    server.invites[CODE] = invite({ kind: "STAKED", stakeLux: "1000000000" });
    await showApp({ path: `/join/${CODE}`, server, wallet });
    await until(() => hasButton("Sign in with your wallet") && !button("Sign in with your wallet").disabled);
    await click(button("Sign in with your wallet"));
    await until(() => document.querySelector(".gate [role=alert]"));
    expect(server.logins).toEqual([]);
  });
});

it("keeps exact JSON for the driver", () => {
  expect(encodeDriverJson({ stake_lux: 1_000_000_000n })).toBe('{"stake_lux":1000000000}');
});
