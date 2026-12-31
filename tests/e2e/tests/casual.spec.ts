import { MATE, play } from "../harness/play.ts";
import { expect, test } from "../harness/stage.ts";

test("a casual game to checkmate, one player on a phone", async ({ stage }) => {
  const server = await stage.casualServer();
  const [desktop, phone] = [await stage.player("desktop"), await stage.player("phone")];
  await Promise.all([desktop.goto(server.url), phone.goto(server.url)]);

  await desktop.openCasualTable("White");
  await expect(phone.joinButton()).toBeVisible();
  await phone.expectNoSidewaysScroll();
  await Promise.all([desktop.expectDarkWithDisclaimer(), phone.expectDarkWithDisclaimer()]);

  await phone.press(phone.joinButton());
  await Promise.all([desktop, phone].map((player) => expect(player.page).toHaveURL(/\/play\/[0-9a-f-]{36}$/)));
  expect(phone.matchId).toBe(desktop.matchId);
  const { matchId } = desktop;

  await phone.expectNoSidewaysScroll();
  const sizes = await phone.page.locator(".game-board .cell").evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect()).map(({ width, height }) => Math.min(width, height)));
  expect(sizes).toHaveLength(64);
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44);
  await phone.expectDarkWithDisclaimer();

  await play(desktop, phone, MATE.slice(0, 2));
  // The same kind of move, made by dragging the piece.
  await desktop.drag(MATE[2]);
  await Promise.all([desktop.expectPlies(3), phone.expectPlies(3)]);
  await play(desktop, phone, MATE.slice(3), 4);

  await expect(desktop.status).toHaveText("You won by checkmate");
  await expect(phone.status).toHaveText("You lost by checkmate");
  const [mine, theirs] = await Promise.all([desktop.verifiedHash("Record matches its hash"), phone.verifiedHash("Record matches its hash")]);
  expect(theirs).toBe(mine);
  expect(await stage.storedGame(matchId)).toMatchObject({ kind: "CASUAL", hash: mine, result: 1, termination: 1, ply: 7 });
  await phone.expectNoSidewaysScroll();
  await Promise.all([desktop.expectDarkWithDisclaimer(), phone.expectDarkWithDisclaimer()]);
});
