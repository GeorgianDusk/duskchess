import { ALICE, BOB, CONTRACT_ID, STAKE } from "../harness/accounts.ts";
import {
  callsBy,
  deposit,
  depositButton,
  expectPaidOut,
  jobOf,
  MATE,
  play,
  serverLooksAgain,
  sitDownForAStake,
  stakePanel,
} from "../harness/play.ts";
import { expect, test, type Stage } from "../harness/stage.ts";

const reportOf = (stage: Stage, matchId: string) =>
  stage.db.one("SELECT status, decision, review_note FROM anticheat_reports WHERE match_id = $1", [matchId]);

test("a private staked win pays the winner both stakes", async ({ stage }) => {
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  const { white, black, matchId } = seated;
  const { chain } = stage;

  await test.step("a reload during funding restores the stake and the same pending deposit", async () => {
    const from = black.received.length;
    await black.reload();
    await expect(stakePanel(black)).toBeVisible();
    const later = black.received.slice(from);
    expect(later.filter((message) => message.t === "match.ready_check")).toEqual([]);
    expect(later.find((message) => message.t === "match.state")).toMatchObject({
      d: { matchId, phase: "FUNDING", readyDeadline: null, escrow: { state: "AWAITING_CREATE", stakeLux: String(STAKE) } },
    });
    expect(new Set((await black.context.cookies()).map((cookie) => cookie.name))).toEqual(new Set(["duskchess"]));
  });

  await expect(stakePanel(black)).toContainText("deposits first. You’re next.");
  await expect(stakePanel(white)).toContainText("Players, entry and match checked by your browser.");
  expect([white.wallet!.signedCalls, black.wallet!.signedCalls]).toEqual([[], []]);
  await white.press(depositButton(white));
  await expect(depositButton(black)).toBeEnabled();
  expect(white.wallet!.approved.at(-1)).toMatchObject({
    origin: server.url,
    params: {
      privacy: "public", contractId: `0x${CONTRACT_ID}`, fnName: "create_match", deposit: String(STAKE),
      display: { title: "Deposit your Dusk.Chess entry" },
    },
  });

  await test.step("no game starts before the second deposit is final", async () => {
    chain.holdFinality();
    await black.press(depositButton(black));
    await expect.poll(() => [...chain.matches.values()][0]!.state).toBe("Funded");
    await expect(stakePanel(black)).toContainText("Deposit received — confirming…");
    // The server sees both stakes at the tip, again and again, and still doesn't start.
    await serverLooksAgain(stage, 2, async () => (await stage.db.match(matchId)).phase, "FUNDING");
    for (const player of [white, black]) {
      await expect(player.status).toHaveText("Both entries go in before the first move");
      await expect(stakePanel(player).getByText("Deposits confirmed")).toHaveCount(0);
      expect(player.received.filter((message) => message.t === "match.state" && message.d.phase === "LIVE")).toEqual([]);
    }
    chain.releaseFinality();
  });

  await play(white, black, MATE.slice(0, 2));
  const { fundedAt } = [...chain.matches.values()][0]!;
  for (const player of [white, black]) {
    const panel = stakePanel(player);
    await expect(panel).toContainText("Deposits confirmed");
    await player.press(panel.getByText("Match details"));
    await expect(panel.getByText(`block ${fundedAt}`, { exact: true })).toBeVisible();
    await player.press(panel.getByText("Match details"));
  }
  await play(white, black, MATE.slice(2), 3);
  await expect(white.status).toHaveText("You won by checkmate");
  await expect(black.status).toHaveText("You lost by checkmate");

  await expectPaidOut(stage, seated, { resolution: "WhiteWin", whiteWon: STAKE, blackWon: -STAKE });
  expect(await reportOf(stage, matchId)).toEqual({ status: "CLEAR", decision: "AUTO_CLEAR", review_note: null });
  // Two people came, and two sessions exist: no login, reload or reconnect left a third one behind.
  expect(await stage.db.rows("SELECT account FROM sessions ORDER BY account")).toEqual([{ account: ALICE }, { account: BOB }]);
});

test("a private staked draw gives both stakes back", async ({ stage }) => {
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  const { white, black, matchId } = seated;
  await deposit(stage, seated);
  await play(white, black, ["e2e4", "e7e5", "g1f3"]);
  await white.press(white.button("Offer draw"));
  await expect(white.button("Draw offered")).toBeDisabled();
  await black.press(black.button("Accept draw"));
  for (const player of [white, black]) await expect(player.status).toHaveText("Draw by agreement");

  await expectPaidOut(stage, seated, { resolution: "Draw", whiteWon: 0n, blackWon: 0n });
  expect(await reportOf(stage, matchId)).toMatchObject({ status: "CLEAR", decision: "AUTO_CLEAR" });
});

test("a flagged game that nobody reviews is void", async ({ stage }) => {
  stage.engine.verdict = "FLAGGED";
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  const { white, black, matchId } = seated;
  await deposit(stage, seated);
  await play(white, black, MATE);
  await expect(white.status).toHaveText("You won by checkmate");

  const { chain } = stage;
  const [match] = [...chain.matches.values()];
  await expect.poll(async () => ({ ...(await jobOf(stage, matchId)), ...(await reportOf(stage, matchId)) })).toMatchObject({ step: "HOLD", status: "FLAGGED" });
  const cutoff = BigInt((await jobOf(stage, matchId)).review_cutoff);
  expect(cutoff).toBe(match!.settlementDeadline - 2_160n);

  const expectHeld = async (): Promise<void> => {
    const undecided = async (): Promise<string> => {
      const { step, outcome } = await jobOf(stage, matchId);
      return `${step} ${outcome}`;
    };
    await serverLooksAgain(stage, 3, undecided, "HOLD null");
    expect(chain.height).toBeLessThan(cutoff);
    expect(await reportOf(stage, matchId)).toEqual({ status: "FLAGGED", decision: null, review_note: null });
    expect(match).toMatchObject({ state: "Verification", whiteLux: STAKE, blackLux: STAKE });
    for (const player of [white, black]) await expect(stakePanel(player).locator('[aria-current="step"]')).toContainText("Fair-play check");
  };
  await expectHeld();
  // Close to the cutoff, with room for the blocks that come while the server looks again.
  chain.advanceTo(cutoff - 40n);
  await expectHeld();
  expect(callsBy(stage, stage.gasAccount)).toEqual(["begin_verification"]);

  chain.advanceTo(cutoff);
  for (const player of [white, black]) await expect(stakePanel(player)).toContainText("This game was voided after review");
  await expectPaidOut(stage, seated, { resolution: "Void", whiteWon: 0n, blackWon: 0n });
  expect(await reportOf(stage, matchId)).toEqual({ status: "FLAGGED", decision: "TIMEOUT_VOID", review_note: null });
  // What happened on the board stays as it was.
  expect(await stage.storedGame(matchId)).toMatchObject({ result: 1, termination: 1 });
});

test("K6: killed between the mating move and its result", async ({ stage }) => {
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  const { white, black, matchId } = seated;
  await deposit(stage, seated);
  await play(white, black, MATE.slice(0, 6));

  // A result frees both players in the same transaction, so holding their rows keeps it from being stored.
  const hold = await stage.db.hold("SELECT id FROM sessions WHERE active_match_id = $1 ORDER BY id FOR UPDATE", [matchId]);
  await white.move(MATE[6]);
  await expect.poll(async () => (await stage.db.moves(matchId)).length, { intervals: [50] }).toBe(7);
  await expect.poll(async () => (await hold.waiting()).length, { intervals: [50] }).toBeGreaterThan(0);
  await server.kill();
  await hold.cancelWaiting();
  await hold.release();
  expect(await stage.db.match(matchId)).toMatchObject({ phase: "LIVE", ply: 7, game_hash: null });
  expect(await stage.db.rows("SELECT match_id FROM settlement_jobs")).toEqual([]);

  await server.start();
  await expect(white.status).toHaveText("You won by checkmate");
  await expect(black.status).toHaveText("You lost by checkmate");
  await expectPaidOut(stage, seated, { resolution: "WhiteWin", whiteWon: STAKE, blackWon: -STAKE });
});
