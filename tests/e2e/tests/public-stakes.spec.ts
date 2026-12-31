import { randomUUID } from "node:crypto";
import { ALICE, BOB } from "../harness/accounts.ts";
import { signIn } from "../harness/play.ts";
import type { Player } from "../harness/player.ts";
import { expect, test } from "../harness/stage.ts";

/** A message written by hand, on a socket of its own, from inside the page and with its cookie. Returns the answer. */
const handWritten = (player: Player, t: string, d: unknown): Promise<{ t: string; d: { code?: string; seekId?: string; matchId?: string } }> =>
  player.page.evaluate(
    ({ id, text }) =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`${location.origin.replace("http", "ws")}/ws`);
        socket.onerror = () => reject(new Error("the socket failed"));
        socket.onopen = () => socket.send(text);
        socket.onmessage = ({ data }) => {
          const answer = JSON.parse(String(data));
          if (answer.id !== id) return;
          socket.close();
          resolve({ t: answer.t, d: answer.d });
        };
      }),
    ((id) => ({ id, text: JSON.stringify({ v: 1, id, t, d }) }))(randomUUID())
  );

const PUBLIC_STAKE = { kind: "STAKED", visibility: "PUBLIC", time: "3+0", side: "white", stakeLux: "1000000000" };

test("public staked tables stay shut while the flag is off (B14)", async ({ stage }) => {
  const server = await stage.stakedServer();
  const [alice, bob] = [await stage.player("desktop", ALICE), await stage.player("phone", BOB)];
  await alice.goto(server.url);
  const form = await alice.fillNewTable("Play for $DUSK", "White");
  await expect(form.getByRole("group", { name: "Mode" }).locator("label")).toHaveText(["Casual · Free", "Play for $DUSK"]);
  await expect(alice.page.getByText("Open · $DUSK")).toHaveCount(0);

  // Signed in, funded, and every service healthy, so the flag is the only thing in the way.
  await signIn(alice);
  await bob.goto(server.url);
  await bob.fillNewTable("Play for $DUSK", "White");
  await signIn(bob);
  expect(await handWritten(alice, "seek.create", PUBLIC_STAKE)).toEqual({ t: "error", d: { code: "PUBLIC_STAKED_DISABLED" } });
  expect(await stage.db.rows("SELECT id FROM lobby_seeks")).toEqual([]);

  // The same message for a private table works. Such a table that is public in the database can't be joined either.
  const made = await handWritten(alice, "seek.create", { ...PUBLIC_STAKE, visibility: "PRIVATE" });
  expect(made).toMatchObject({ t: "ack", d: { seekId: expect.any(String) } });
  const { seekId } = made.d;
  await stage.db.rows("UPDATE lobby_seeks SET visibility = 'PUBLIC' WHERE id = $1", [seekId]);
  expect(await handWritten(bob, "seek.join", { seekId })).toEqual({ t: "error", d: { code: "PUBLIC_STAKED_DISABLED" } });
  expect(await stage.db.rows("SELECT id FROM matches")).toEqual([]);
  await stage.db.rows("UPDATE lobby_seeks SET visibility = 'PRIVATE' WHERE id = $1", [seekId]);
  expect(await handWritten(bob, "seek.join", { seekId })).toMatchObject({ t: "ack", d: { matchId: expect.any(String) } });
});

test("the same checks see the difference once the flag is on", async ({ stage }) => {
  const server = await stage.stakedServer({ PUBLIC_STAKED_LOBBY_ENABLED: "true" });
  const guest = await stage.player("desktop");
  await guest.goto(server.url);
  const form = await guest.fillNewTable("Casual · Free", "White");
  await expect(form.getByRole("group", { name: "Mode" }).locator("label")).toHaveText(["Casual · Free", "Play for $DUSK", "Open · $DUSK"]);
  expect(await handWritten(guest, "seek.create", PUBLIC_STAKE)).toEqual({ t: "error", d: { code: "WALLET_REQUIRED" } });
});
