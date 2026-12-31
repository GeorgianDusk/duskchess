// A stand-in that speaks UCI. FAKE_ENGINE picks how it misbehaves. FAKE_GAME makes it agree with every move of a game.
// Every start adds one byte to the file FAKE_STARTS names. "env" calls itself by the names of all variables it can see.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.env.FAKE_ENGINE ?? "ok";
if (process.env.FAKE_STARTS) appendFileSync(process.env.FAKE_STARTS, "x");
const game = (process.env.FAKE_GAME ?? "").split(" ");
let played = 0;
const say = (text) => process.stdout.write(`${text}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "uci") {
    if (mode === "silent") return;
    say(`id name ${mode === "env" ? Object.keys(process.env).sort().join(" ") : "Fakefish 1"}`);
    say("uciok");
  } else if (line === "isready") say("readyok");
  else if (line.startsWith("position ")) played = line.split(" moves ")[1]?.split(" ").length ?? 0;
  else if (line.startsWith("go ")) {
    if (mode === "hang") return;
    if (mode === "crash") process.exit(3);
    // Says hello like a healthy engine, and then has nothing to say about any position.
    if (mode === "mute") return say("bestmove (none)");
    const move = / searchmoves (\S+)/.exec(line)?.[1] ?? game[played] ?? "a1a1";
    say(`info depth 1 multipv 1 score cp 900 lowerbound nodes 1 pv h1h1`);
    say(`info depth 1 multipv 1 score cp 20 nodes 1 pv ${move}`);
    say(`bestmove ${move}`);
  } else if (line === "quit" && mode !== "hang") process.exit(0);
});
