/** Stand-ins for the signer daemon (§2.5) and the engine worker (§2.4), behind the same HTTP routes. */
import { decodeRecord, encodeRecord, RESULT } from "@duskchess/game-record";
import { analyzeRequest, analyzeResponse, type AnalyzeResponse } from "@duskchess/protocol/engine";
import { createHash } from "node:crypto";
import { base58, CONTRACT_ID, REFEREE } from "./accounts.ts";
import type { Chain } from "./chain.ts";
import { json, listen, type Reply } from "./http.ts";
import { attestation, sign, type Outcome } from "./signatures.ts";

export const SIGNER_TOKEN = "e2e-signer-token";

/** One decision per match and domain, for good. Signs only the board's result or `Void`, and never a bare hash. */
export class SignerServer {
  readonly journal = new Map<string, { gameHash: string; outcome: Outcome | null; signature: string }>();
  readonly #chain: Chain;
  url = "";
  #close = async (): Promise<void> => {};

  constructor(chain: Chain) {
    this.#chain = chain;
  }
  close = (): Promise<void> => this.#close();

  async start(port: number): Promise<void> {
    const { url, close } = await listen(port, (request, path, body): Reply => {
      if (request.headers.authorization !== `Bearer ${SIGNER_TOKEN}`) return json({ error: "unauthorized" }, 401);
      if (path === "/v1/status") {
        const nodeTip = Number(this.#chain.height);
        return json({ refereePk: REFEREE, contractId: CONTRACT_ID, journalEntries: this.journal.size, nodeTip, role: "signer" });
      }
      const asked = JSON.parse(body.toString("utf8")) as { matchId: string; record: string; outcome?: Outcome };
      if (path === "/v1/verify") return json(this.#sign(asked.matchId, asked.record, null));
      if (path === "/v1/settle") return json(this.#sign(asked.matchId, asked.record, asked.outcome!));
      return json({ error: "not found" }, 404);
    });
    this.url = url;
    this.#close = close;
  }

  #sign(matchId: string, base64: string, outcome: Outcome | null): { gameHash: string; signature: string } {
    const refuse = (why: string): never => {
      throw new Error(why);
    };
    const bytes = Buffer.from(base64, "base64");
    const record = decodeRecord(bytes);
    if (!Buffer.from(encodeRecord(record)).equals(bytes)) refuse("the record isn't canonical");
    if (record.chainId !== 2 || record.contractId !== CONTRACT_ID || record.matchId !== matchId) refuse("the record is for another match");
    const board = (Object.keys(RESULT) as Outcome[]).find((name) => RESULT[name] === record.result);
    if (outcome && outcome !== "Void" && outcome !== board) refuse("the record shows another result");

    const chain = this.#chain;
    const match = chain.matches.get(matchId) ?? refuse("no such match");
    const gameHash = createHash("sha256").update(bytes).digest("hex");
    if (match.state !== "Funded" && !(outcome && match.state === "Verification")) refuse(`cannot sign in state ${match.state}`);
    // As `Referee::sign` does. The chain has committed to one game, whatever this journal remembers.
    if (match.state === "Verification" && match.gameHash !== gameHash) refuse("verification game_hash mismatch");
    if (match.fundedAt > chain.finalized) refuse("the funding isn't final");
    if (chain.height + 6n > match.settlementDeadline) refuse("too close to the deadline");

    for (const domain of ["verify", "settle"]) {
      const decided = this.journal.get(`${matchId}:${domain}`);
      if (decided && decided.gameHash !== gameHash) refuse("another game hash is on record");
      if (decided && domain === "settle" && outcome && decided.outcome !== outcome) refuse("another outcome is on record");
    }
    const { white, black, stakeLux } = match;
    const signature = base58(sign(REFEREE, attestation({ contractId: CONTRACT_ID, matchId, white, black, stakeLux, gameHash }, outcome)));
    this.journal.set(`${matchId}:${outcome ? "settle" : "verify"}`, { gameHash, outcome, signature });
    return { gameHash, signature };
  }
}

/** Says about every game what the test wants it to say. */
export class EngineServer {
  verdict: "CLEAR" | "FLAGGED" = "CLEAR";
  readonly analysed: string[] = [];
  url = "";
  #close = async (): Promise<void> => {};
  close = (): Promise<void> => this.#close();

  async start(port: number): Promise<void> {
    const { url, close } = await listen(port, (_, path, body): Reply => {
      if (path === "/healthz") return json({ ok: true });
      if (path !== "/v1/analyze") return json({ error: "not found" }, 404);
      const { matchId } = analyzeRequest.parse(JSON.parse(body.toString("utf8")));
      this.analysed.push(matchId);
      const flagged = this.verdict === "FLAGGED";
      const player = {
        status: this.verdict,
        positions: 20,
        acpl: flagged ? 4 : 62,
        top1Rate: flagged ? 0.96 : 0.31,
        top3Rate: flagged ? 1 : 0.58,
        timedMoves: 20,
        timeEntropy: flagged ? 0.2 : 2.1,
        engineSignal: flagged,
        timingSignal: flagged,
      };
      return json(
        analyzeResponse.parse({
          matchId,
          status: this.verdict,
          engine: "e2e stand-in",
          engineSha256: "ab".repeat(32),
          params: { calibrated: false },
          white: player,
          black: { ...player, status: "CLEAR", engineSignal: false, timingSignal: false },
          durationMs: 1,
          error: null,
        } satisfies AnalyzeResponse)
      );
    });
    this.url = url;
    this.#close = close;
  }
}
