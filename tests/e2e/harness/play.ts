/** What several tests do: sit down, pay in, play, and count the money afterwards. */
import { expect } from "@playwright/test";
import { ALICE, BOB, STAKE, START_LUX } from "./accounts.ts";
import type { Player } from "./player.ts";
import type { GameServer } from "./server.ts";
import type { Stage } from "./stage.ts";

/** Scholar's mate. White wins on the seventh ply. */
export const MATE = ["e2e4", "e7e5", "d1h5", "b8c6", "f1c4", "g8f6", "h5f7"] as const;

/** Plays `moves` from ply `from` on. Each one has to appear on both pages before the next is made. */
export async function play(white: Player, black: Player, moves: readonly string[], from = 1): Promise<void> {
  for (const [i, uci] of moves.entries()) {
    const ply = from + i;
    await (ply % 2 === 1 ? white : black).move(uci);
    await Promise.all([white.expectPlies(ply), black.expectPlies(ply)]);
  }
}

export type Seated = { white: Player; black: Player; matchId: string };

async function atTheBoard(white: Player, black: Player): Promise<Seated> {
  await Promise.all([white, black].map((player) => expect(player.page).toHaveURL(/\/play\/[0-9a-f-]{36}$/)));
  expect(black.matchId).toBe(white.matchId);
  return { white, black, matchId: white.matchId };
}

/** White opens a casual table on a desktop, and Black joins it from the lobby on a phone. */
export async function sitDownCasually(stage: Stage, server: GameServer): Promise<Seated> {
  const [white, black] = [await stage.player("desktop"), await stage.player("phone")];
  await Promise.all([white.goto(server.url), black.goto(server.url)]);
  await white.openCasualTable("White");
  await black.press(black.joinButton());
  return atTheBoard(white, black);
}

// ---------------------------------------------------------------- staked games

/** The rest of the page needs the gate to be gone, so the caller's own button is the sign that the login worked. */
export async function signIn(player: Player): Promise<void> {
  await expect.poll(async () => (await player.context.cookies()).length).toBe(1);
  const before = await player.context.cookies();
  await player.connectWallet();
  await player.press(player.button("Sign in with your wallet"));

  // The login replaces the cookie and the server drops the old socket with 4001 (B04). The page comes back by itself.
  await expect.poll(async () => (await player.sockets()).map((socket) => socket.closed)).toEqual([4001, null]);
  await expect(player.button("Sign in with your wallet")).toHaveCount(0);
  expect(player.wallet!.approved.at(-1)).toMatchObject({
    method: "dusk_signAuth",
    params: { statement: "Sign in to Dusk.Chess (testnet). This moves no funds." },
  });
  const after = await player.context.cookies();
  expect(after.map(({ name, httpOnly, sameSite }) => ({ name, httpOnly, sameSite }))).toEqual([{ name: "duskchess", httpOnly: true, sameSite: "Lax" }]);
  expect(after[0]!.value).not.toBe(before[0]!.value);
}

/** Alice opens a private staked table and Bob follows her link. Alice can deposit immediately. */
export async function sitDownForAStake(stage: Stage, server: GameServer): Promise<Seated> {
  const [white, black] = [await stage.player("desktop", ALICE), await stage.player("phone", BOB)];
  await white.goto(server.url);
  const form = await white.fillNewTable("Play for $DUSK", "White");
  await form.getByLabel("Entry in $DUSK").fill("1");
  await signIn(white);
  await white.press(white.button("Open table"));
  await expect(white.page.getByRole("heading", { name: "Your table is open" })).toBeVisible();

  const link = await white.inviteLink();
  expect(link).toMatch(new RegExp(`^${server.url}/join/[0-9A-HJKMNP-TV-Z]{10}$`));
  await black.goto(link);
  await expect(black.page.getByText("1 $DUSK entry each · 2 $DUSK prize")).toBeVisible();
  await black.expectDarkWithDisclaimer();
  await signIn(black);
  await black.press(black.button("Join · 1 $DUSK"));
  const seated = await atTheBoard(white, black);
  for (const player of [white, black]) {
    await expect(stakePanel(player)).toBeVisible();
    expect(player.received.some((m) => m.t === "match.ready_check")).toBe(false);
    expect(player.received.find((m) => m.t === "match.state")).toMatchObject({
      d: { matchId: seated.matchId, phase: "FUNDING", escrow: { state: "AWAITING_CREATE", stakeLux: String(STAKE) } },
    });
  }
  await expect(depositButton(white)).toBeEnabled();
  return seated;
}

export const stakePanel = (player: Player) => player.page.getByRole("region", { name: "Entry and prize", exact: true });
export const transaction = (player: Player) => player.page.getByRole("region", { name: "Your transaction" });

export const depositButton = (player: Player) => player.button("Deposit 1 $DUSK");

/** Both deposits, each approved in a wallet after the page's own check. Ends with a live game. Returns the escrow's match ID. */
export async function deposit(stage: Stage, { white, black }: Seated): Promise<string> {
  for (const [player, state] of [[white, "Created"], [black, "Funded"]] as const) {
    await expect(stakePanel(player)).toContainText("Players, entry and match checked by your browser.");
    await player.press(depositButton(player));
    await expect.poll(() => [...stage.chain.matches.values()].map((match) => match.state)).toEqual([state]);
  }
  await expect(white.status).toHaveText("Your move");
  await expect(black.status).toHaveText("White to move");
  return [...stage.chain.matches.keys()][0]!;
}

/** What an account won or lost by playing, in LUX, with the gas it paid itself left out. */
export const wonBy = ({ chain }: Stage, account: string): bigint => chain.balance(account) + chain.gasPaidBy(account) - START_LUX;

/** The calls that an account got into blocks. Every one has to have worked. */
export function callsBy({ chain }: Stage, account: string): string[] {
  const sent = chain.sentBy(account);
  expect(sent.map((receipt) => receipt.error)).toEqual(sent.map(() => null));
  return sent.map((receipt) => receipt.tx.fnName);
}

export const jobOf = (stage: Stage, matchId: string) =>
  stage.db.one<{ step: string; outcome: number | null; review_cutoff: string }>("SELECT * FROM settlement_jobs WHERE match_id = $1", [matchId]);

/** Lets the server look at the chain `times` more times from start to end, while `still` stays as it is. */
export async function serverLooksAgain(stage: Stage, times: number, still: () => Promise<string>, want: string): Promise<void> {
  const from = stage.node.tipReads;
  await expect(async () => {
    expect(await still()).toBe(want);
    expect(stage.node.tipReads).toBeGreaterThan(from + times);
  }).toPass({ intervals: [100], timeout: 20_000 });
  expect(await still()).toBe(want);
}

/** Everything is paid, on the pages and on the chain, and the chain holds the hash that both pages worked out. */
export async function expectPaidOut(
  stage: Stage,
  { white, black, matchId }: Seated,
  want: Readonly<{ resolution: "WhiteWin" | "Draw" | "Void"; whiteWon: bigint; blackWon: bigint }>
): Promise<void> {
  const { chain } = stage;
  const paid = want.resolution === "WhiteWin" ? "2 $DUSK sent to " : "Both entries returned";
  for (const player of [white, black]) await expect(stakePanel(player)).toContainText(paid, { timeout: 45_000 });
  const hashes = await Promise.all([white, black].map((player) => player.verifiedHash("Record matches the hash on chain")));
  const { hash } = await stage.storedGame(matchId);
  const [match] = [...chain.matches.values()];
  expect(hashes).toEqual([hash, hash]);
  expect(match).toMatchObject({ state: "Claimed", resolution: want.resolution, gameHash: hash, whiteLux: 0n, blackLux: 0n });

  expect({ white: wonBy(stage, ALICE), black: wonBy(stage, BOB) }).toEqual({ white: want.whiteWon, black: want.blackWon });
  expect(await stage.node.totalLocked()).toBe(0n);
  // One deposit each, and the server did the rest: one commit, one result, and one payout for everyone who is owed.
  expect([callsBy(stage, ALICE), callsBy(stage, BOB)]).toEqual([["create_match"], ["join_match"]]);
  const payouts = [want.whiteWon, want.blackWon].filter((won) => won > -STAKE).map(() => "claim_for");
  expect(callsBy(stage, stage.gasAccount)).toEqual(["begin_verification", "settle", ...payouts]);
  expect(stage.signer.journal.size).toBe(2);
  expect(await jobOf(stage, matchId)).toMatchObject({ step: "DONE" });
}
