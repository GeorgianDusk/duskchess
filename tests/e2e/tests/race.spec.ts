import { play } from "../harness/play.ts";
import { expect, test } from "../harness/stage.ts";

test("two people join one table at the same moment (B01)", async ({ stage }) => {
  const server = await stage.casualServer();
  const [host, ...joiners] = [await stage.player("desktop"), await stage.player("desktop"), await stage.player("phone")];
  await Promise.all([host!, ...joiners].map((player) => player.goto(server.url)));
  await host!.openCasualTable("White");
  for (const player of joiners) await expect(player.joinButton()).toBeEnabled();

  // The host's row is held, so both claims are under way in the database before either of them can win.
  const hold = await stage.db.hold(
    "SELECT s.id FROM sessions s JOIN lobby_seeks k ON k.creator_session_id = s.id WHERE k.status = 'OPEN' FOR UPDATE OF s",
    []
  );
  await Promise.all(joiners.map((player) => player.press(player.joinButton())));
  await expect.poll(async () => (await hold.waiting()).length, { intervals: [50] }).toBe(2);
  await hold.release();

  await expect(host!.page).toHaveURL(/\/play\//);
  await expect.poll(() => joiners.filter((player) => player.page.url().includes("/play/")).length).toBe(1);
  const winner = joiners.find((player) => player.page.url().includes("/play/"))!;
  const loser = joiners.find((player) => player !== winner)!;
  expect(winner.matchId).toBe(host!.matchId);

  await expect(loser.page.getByRole("alert")).toHaveText("This table has closed, or someone else sat down first.");
  expect(loser.received.flatMap((message) => (message.t === "error" ? [message.d.code] : []))).toEqual(["SEEK_GONE"]);
  expect(winner.received.filter((message) => message.t === "error")).toEqual([]);
  await expect(loser.joinButton()).toHaveCount(0);
  await play(host!, winner, ["e2e4", "e7e5"]);

  // Still in the lobby, tied to no game, and free to open a table.
  expect(new URL(loser.page.url()).pathname).toBe("/");
  expect(loser.received.filter((message) => message.t === "match.state")).toEqual([]);
  expect(await stage.db.rows("SELECT id FROM matches")).toEqual([{ id: winner.matchId }]);
  expect(await stage.db.rows("SELECT active_match_id FROM sessions WHERE active_match_id IS NULL")).toHaveLength(1);
  await loser.openCasualTable("White");
});
