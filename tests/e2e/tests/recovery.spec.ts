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

test("K12: every server is gone after funding, and both stakes come back", async ({ stage }) => {
  const server = await stage.stakedServer();
  const seated = await sitDownForAStake(stage, server);
  await deposit(stage, seated);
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
  const escrow = (player: Player) => player.page.getByRole("region", { name: "Phase 1 escrow" });
  for (const player of [alice, bob]) {
    player.requested.length = 0;
    await player.goto(`${host.url}/duskchess/recover.html`);
    await expect(player.page.getByRole("heading", { name: "Recover your stake" })).toBeVisible();
    await player.expectDarkWithDisclaimer();
    if (player.device === "phone") await player.expectNoSidewaysScroll();
    await player.connectWallet();
    // Before the deadline there is nothing to press.
    await expect(escrow(player).getByRole("heading", { name: /^Refund opens in \d+ blocks/ })).toBeVisible();
    await expect(player.button("Expire match")).toHaveCount(0);
    await expect(player.button("Claim")).toHaveCount(0);
  }

  chain.advanceTo(match!.settlementDeadline);
  const send = async (player: Player, name: string, title: string): Promise<void> => {
    await player.press(player.button(name));
    await expect(transaction(player).getByRole("heading")).toHaveText(title);
    await expect(transaction(player).locator(".badge")).toHaveText("Final");
  };
  for (const player of [alice, bob]) await expect(player.button("Expire match")).toBeEnabled();
  await send(alice, "Expire match", "Expire match");
  expect(match).toMatchObject({ state: "Expired", resolution: "Expired" });
  await Promise.all([alice, bob].map((player) => send(player, "Claim", "Claim payout")));
  for (const player of [alice, bob]) await expect(escrow(player)).toContainText("No match here holds DUSK for this account.");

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
