import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { ALICE, BOB } from "../harness/accounts.ts";
import { freePort, listen, type Reply } from "../harness/http.ts";
import { callsBy, deposit, MATE, play, sitDownForAStake, transaction, wonBy } from "../harness/play.ts";
import type { Player } from "../harness/player.ts";
import { expect, test } from "../harness/stage.ts";
import { PUBLIC_NODE } from "../harness/wallet.ts";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** A host that knows nothing but files in one folder: no rewrites, no API, no fallback page. */
const staticHost = async (dist: string, folder: string) => {
  const missing: string[] = [];
  const host = await listen(await freePort(), async (_, path): Promise<Reply> => {
    const file = path.startsWith(folder) ? normalize(join(dist, path.slice(folder.length))) : null;
    const type = file?.startsWith(normalize(dist)) ? TYPES[extname(file)] : undefined;
    const body = file && type ? await readFile(file).catch(() => null) : null;
    if (body) return { status: 200, type: type!, body };
    missing.push(path);
    return { status: 404, type: "text/plain", body: "not found" };
  });
  return { ...host, missing };
};

test("K12: every server is gone after funding, and both entries come back", async ({ stage }) => {
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  const matchId = await deposit(stage, seated);
  await play(seated.white, seated.black, MATE.slice(0, 2));

  // The game server, the signer and the engine. Only a Dusk node and the players' own browsers are left.
  await server.kill();
  await Promise.all([stage.signer.close(), stage.engine.close()]);
  for (const { url } of [server, stage.signer, stage.engine]) await expect(fetch(url)).rejects.toThrow();

  const { chain } = stage;
  const [match] = [...chain.matches.values()];
  expect(match).toMatchObject({ state: "Funded" });
  expect(await stage.node.totalLocked()).toBe(match!.stakeLux * 2n);
  // As on the real chain, the page gets to read a match before six more blocks make its records too old to act on.
  chain.stop();
  chain.start(900);

  const host = await staticHost(stage.webDist, "/duskchess/");
  const { white: alice, black: bob } = seated;
  const current = (player: Player) => player.page.getByRole("region", { name: "Current matches" });
  const empty = "Nothing to claim for this wallet.";
  for (const player of [alice, bob]) {
    player.requested.length = 0;
    await player.goto(`${host.url}/duskchess/recover.html`);
    await expect(player.page).toHaveTitle("Get your $DUSK back · Dusk.Chess");
    await expect(player.page.getByRole("heading", { name: "Get your $DUSK back" })).toBeVisible();
    await expect(player.page.getByText("Advanced", { exact: true })).toBeVisible();
    await expect(player.page.getByLabel("Dusk node")).toBeHidden();
    await player.expectDarkWithDisclaimer();
    if (player.device === "phone") await player.expectNoSidewaysScroll();
    await player.connectWallet();
    // Before the deadline there is nothing to press.
    await expect(current(player).getByRole("heading", { name: /^Refund opens in ~\d+ (?:s|min|h(?: \d+ min)?)$/ })).toBeVisible();
    await expect(player.page.getByRole("region", { name: "Older matches" })).toContainText(empty);
    await expect(player.button("Close match")).toHaveCount(0);
    await expect(player.button("Claim")).toHaveCount(0);
  }

  chain.advanceTo(match!.settlementDeadline);
  const expectDone = async (player: Player, title: string, walletTitle: string): Promise<void> => {
    await expect(transaction(player).getByRole("heading")).toHaveText(title);
    await expect(transaction(player).locator(".badge")).toHaveText("Done");
    expect(player.wallet!.approved.at(-1)?.params).toMatchObject({ display: { title: walletTitle } });
  };
  for (const player of [alice, bob]) {
    await expect(current(player).getByRole("heading", { name: "Refund ready" })).toBeVisible();
    await expect(player.button("Close match")).toBeEnabled();
  }
  // The close reaches a block but takes longer than the page's five-minute wait. Checking again must not send it twice.
  chain.holdFinality();
  const now = Date.now();
  await alice.page.clock.setFixedTime(now);
  await alice.press(alice.button("Close match"));
  await expect(transaction(alice).locator(".badge")).toHaveText("Confirming");
  await alice.page.clock.setFixedTime(now + 301_000);
  await expect(transaction(alice).locator(".badge")).toHaveText("Still waiting");
  const close = chain.sentBy(ALICE).at(-1)!;
  expect(close.tx.fnName).toBe("expire");
  chain.releaseFinality();
  await expect.poll(() => chain.finalized).toBeGreaterThanOrEqual(close.blockHeight);
  await alice.press(alice.button("Check again"));
  await expectDone(alice, "Close match", "Close Dusk.Chess match");
  expect(match).toMatchObject({ state: "Expired", resolution: "Expired" });
  const claim = async (player: Player): Promise<void> => {
    await player.press(player.button("Claim"));
    await expectDone(player, "Claim payout", "Claim your $DUSK from Dusk.Chess");
  };
  await Promise.all([alice, bob].map(claim));
  for (const player of [alice, bob]) await expect(current(player)).toContainText(empty);

  // A paid match disappears from the wallet list but can still be checked by ID.
  await alice.press(alice.page.getByText("Advanced", { exact: true }));
  await expect(alice.page.getByRole("heading", { name: "Connection" })).toBeVisible();
  await expect(alice.page.getByLabel("Dusk node")).toHaveValue(PUBLIC_NODE);
  await expect(alice.page.getByRole("heading", { name: "Contracts" })).toBeVisible();
  await alice.page.getByLabel("Match ID").fill(matchId);
  await alice.press(alice.button("Look up"));
  await expect(alice.page.getByRole("heading", { name: "All paid out" })).toBeVisible();

  expect(match).toMatchObject({ state: "Claimed", whiteLux: 0n, blackLux: 0n });
  expect([wonBy(stage, ALICE), wonBy(stage, BOB)]).toEqual([0n, 0n]);
  expect(await stage.node.totalLocked()).toBe(0n);
  expect(callsBy(stage, ALICE)).toEqual(["create_match", "expire", "claim"]);
  expect(callsBy(stage, BOB)).toEqual(["join_match", "claim"]);
  expect(callsBy(stage, stage.gasAccount)).toEqual([]);

  // Files from the static host and reads from the node, and nothing else.
  expect(host.missing).toEqual([]);
  const origins = new Set([alice, bob].flatMap((player) => player.requested.map((url) => url.origin)));
  expect(origins).toEqual(new Set([host.url, PUBLIC_NODE]));
  await host.close();
});
