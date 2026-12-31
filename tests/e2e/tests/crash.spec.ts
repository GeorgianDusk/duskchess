/** Real `SIGKILL`s of a real process (§6.3). The page is never reloaded unless a test says so. */
import { MATE, play, sitDownCasually, type Seated } from "../harness/play.ts";
import { DARK } from "../harness/player.ts";
import type { GameServer } from "../harness/server.ts";
import { expect, test, type Stage } from "../harness/stage.ts";

const lost = "Connection lost. Reconnecting.";

/** Both pages notice, a new process takes over, and both come back without anyone touching them. */
async function restart(stage: Stage, server: GameServer, { white, black, matchId }: Seated): Promise<void> {
  const { owner_epoch: before } = await stage.db.match(matchId);
  for (const player of [white, black]) {
    await expect(player.page.getByText(lost)).toBeVisible();
    await player.page.evaluate(() => Object.assign(window, { sameDocument: true }));
  }
  await server.start();
  expect(new Set(server.pids).size).toBe(server.pids.length);
  for (const player of [white, black]) {
    await expect(player.page.getByText(lost)).toHaveCount(0);
    expect(await player.page.evaluate(() => "sameDocument" in window)).toBe(true);
  }
  expect(Number((await stage.db.match(matchId)).owner_epoch)).toBe(Number(before) + 1);
}

async function expectMate(stage: Stage, { white, black, matchId }: Seated): Promise<void> {
  await expect(white.status).toHaveText("You won by checkmate");
  await expect(black.status).toHaveText("You lost by checkmate");
  const hashes = await Promise.all([white, black].map((player) => player.verifiedHash("Record matches its hash")));
  const { hash, ply } = await stage.storedGame(matchId);
  expect({ hashes, ply }).toEqual({ hashes: [hash, hash], ply: 7 });
  expect((await stage.db.moves(matchId)).map((move) => move.uci)).toEqual(MATE);
}

test("both pages reload in mid-game, and then the server is killed", async ({ stage }) => {
  const server = await stage.casualServer();
  const seated = await sitDownCasually(stage, server);
  const { white, black, matchId } = seated;
  const both = [white, black];

  await test.step("a reload preserves the 60-second first-move countdown", async () => {
    await expect.poll(() => white.firstMoveSeconds(), { intervals: [50] }).toBeLessThanOrEqual(57);
    const before = await Promise.all(both.map((player) => player.firstMoveSeconds()));
    await Promise.all(both.map((player) => player.reload()));
    for (const [i, player] of both.entries()) {
      const now = await player.firstMoveSeconds();
      expect(now).toBeLessThanOrEqual(before[i]!);
      expect(now).toBeGreaterThan(48);
    }
  });

  await play(white, black, MATE.slice(0, 4));
  const turnBegan = Date.now();

  await test.step("a reload shows the same position, moves and clocks", async () => {
    const look = () => Promise.all(both.map(async (player) => ({ position: await player.position(), moves: await player.moveList() })));
    const clocks = () => Promise.all(both.map(async (player) => ({ white: await player.clock("white"), black: await player.clock("black") })));
    const [before, clocksBefore, readAt] = [await look(), await clocks(), Date.now()];
    expect(before[1]).toEqual(before[0]);
    expect(before[0]!.position).toContain("h5, white queen");
    await Promise.all(both.map((player) => player.reload()));
    await Promise.all(both.map((player) => player.expectPlies(4)));
    expect(await look()).toEqual(before);
    for (const player of both) await expect(player.page.locator("body")).toHaveCSS("background-color", DARK);
    const clocksAfter = await clocks();
    const passed = Date.now() - readAt;
    for (const [i, now] of clocksAfter.entries()) {
      // Black's clock stands still. White's went on, by the time that has passed and no more than its rounding.
      expect(now.black).toBe(clocksBefore[i]!.black);
      expect(now.white).toBeLessThanOrEqual(clocksBefore[i]!.white);
      expect(now.white).toBeGreaterThanOrEqual(clocksBefore[i]!.white - passed - 1_000);
    }
  });

  await test.step("SIGKILL, with a move made while nobody is listening", async () => {
    await server.kill();
    const killedAt = Date.now();
    for (const player of both) await expect(player.page.getByText(lost)).toBeVisible();
    await white.move(MATE[4]);
    await expect(white.status).toHaveText("Sending your move");
    expect(await stage.db.moves(matchId)).toHaveLength(4);
    await restart(stage, server, seated);
    const downMs = Date.now() - killedAt;
    await Promise.all(both.map((player) => player.expectPlies(5)));
    const moves = await stage.db.moves(matchId);
    expect(moves.map((move) => move.uci)).toEqual(MATE.slice(0, 5));
    // The outage was nobody's fault, so nobody is charged for it.
    expect(moves[4]!.elapsed_ms).toBeLessThanOrEqual(Date.now() - turnBegan - downMs + 1_000);
  });

  await play(white, black, MATE.slice(5), 6);
  await expectMate(stage, seated);
});

test("K1: killed with a move received but not committed", async ({ stage }) => {
  const server = await stage.casualServer();
  const seated = await sitDownCasually(stage, server);
  const { white, black, matchId } = seated;

  const hold = await stage.db.hold("SELECT id FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
  await white.move(MATE[0]);
  await expect.poll(async () => (await hold.waiting()).length, { intervals: [50] }).toBe(1);
  await server.kill();
  await hold.cancelWaiting();
  await hold.release();
  expect(await stage.db.moves(matchId)).toEqual([]);

  await restart(stage, server, seated);
  await Promise.all([white.expectPlies(1), black.expectPlies(1)]);
  expect(await stage.db.moves(matchId)).toMatchObject([{ ply: 1, uci: MATE[0] }]);
  await play(white, black, MATE.slice(1), 2);
  await expectMate(stage, seated);
});

test("K2: killed with a move committed but not sent", async ({ stage }) => {
  const server = await stage.casualServer();
  const seated = await sitDownCasually(stage, server);
  const { white, black, matchId } = seated;

  // The statement is already with the database when its server dies, so it goes through and nobody hears of it.
  const hold = await stage.db.hold("SELECT id FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
  await white.move(MATE[0]);
  await expect.poll(async () => (await hold.waiting()).length, { intervals: [50] }).toBe(1);
  await server.kill();
  await hold.release();
  await expect.poll(async () => (await stage.db.moves(matchId)).length, { intervals: [50] }).toBe(1);
  const [stored] = await stage.db.moves(matchId);
  await expect(white.status).toHaveText("Sending your move");
  await black.expectPlies(0);

  await restart(stage, server, seated);
  await Promise.all([white.expectPlies(1), black.expectPlies(1)]);
  await play(white, black, MATE.slice(1), 2);
  await expectMate(stage, seated);
  expect((await stage.db.moves(matchId))[0]).toEqual(stored);
});
