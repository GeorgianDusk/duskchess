/**
 * The HTTP routes of a Dusk node over `Chain`. Contract answers are the archive bytes the compiled drivers read, and
 * a question this node doesn't know is an error that fails the test, so a change in what the app asks can't pass by.
 */
import { PHASE0_CONTRACT_ID, type EscrowStatus } from "@duskchess/escrow-client";
import { fundsPage, idListBytes, matchBytes, pageBytes, realDriver, statusBytes } from "../../../packages/escrow-client/test/chain.ts";
import { CONTRACT_ID, DUSK, REFEREE } from "./accounts.ts";
import { TIMING, type Chain, type Receipt, type Transaction } from "./chain.ts";
import { json, listen, type Reply } from "./http.ts";

/** Says that a request came from a page, so a test can wait for what the game server itself has read. */
export const FROM_PAGE = "x-from-page";

/** What a wallet or the gas account sends. Every number is decimal text. */
export type Sent = Record<"signer" | "nonce" | "gasLimit" | "gasPrice" | "deposit" | "contractId" | "fnName" | "data", string>;

const seen = ({ tx, blockHeight, error, gasSpent }: Receipt) => ({
  id: tx.hash,
  blockHeight: Number(blockHeight),
  blockTimestamp: 1_798_761_600 + Number(blockHeight) * 10,
  err: error,
  gasSpent: Number(gasSpent),
  tx: { txType: "Moonlight", memo: null, callData: { contractId: tx.contractId, fnName: tx.fnName, data: tx.data }, json: null },
});

export class NodeServer {
  readonly chain: Chain;
  readonly unknown: string[] = [];
  /** How often the game server has asked for the tip. It does so at the start of every look at a match. */
  tipReads = 0;
  url = "";
  #close = async (): Promise<void> => {};

  constructor(chain: Chain) {
    this.chain = chain;
  }

  async start(port: number): Promise<void> {
    const { url, close } = await listen(port, async (request, path, body) => {
      const reply = await this.#answer(path, body, request.headers[FROM_PAGE] !== undefined);
      if (reply) return reply;
      this.unknown.push(`${request.method} ${path} ${body.toString("utf8").slice(0, 200)}`);
      return json({ error: "this test node doesn't know that" }, 404);
    });
    this.url = url;
    this.#close = close;
  }
  close = (): Promise<void> => this.#close();

  async #answer(path: string, body: Buffer, fromPage: boolean): Promise<Reply | null> {
    const { chain } = this;
    if (path === "/on/node/info") return json({ chain_id: 2, version: "1.7.5", vm_config: { features: {} } });
    if (path === "/on/graphql/query") return this.#query(body.toString("utf8"), fromPage);
    if (path === "/on/transactions/propagate") return this.#propagate(JSON.parse(body.toString("utf8")) as Sent);
    const account = /^\/on\/account:(\w+)\/status$/.exec(path)?.[1];
    if (account) {
      const nonce = chain.nonce(account);
      return { status: 200, type: "application/json", body: `{"balance":${chain.balance(account)},"nonce":${nonce},"next_nonce":${nonce + 1n}}` };
    }
    const [, id, fnName] = /^\/on\/contracts:([0-9a-f]{64})\/(\w+)$/.exec(path) ?? [];
    return id && fnName ? this.#read(id, fnName, new Uint8Array(body)) : null;
  }

  #query(text: string, fromPage: boolean): Reply | null {
    const { chain } = this;
    const pair = { json: { last_block: [Number(chain.height), "00"], last_finalized_block: [Number(chain.finalized), "00"] } };
    const hashes = [...text.matchAll(/\bt([0-9a-f]{64}): tx\(hash: "\1"\)/g)].map((found) => found[1]!);
    if (hashes.length) {
      const found = hashes.map((hash) => [`t${hash}`, chain.receipts.has(hash) ? seen(chain.receipts.get(hash)!) : null]);
      return json({ ...Object.fromEntries(found), pair });
    }
    if (/^\s*query\s*\{\s*lastBlockPair \{ json \} \}/.test(text)) {
      if (!fromPage) this.tipReads++;
      return json({ lastBlockPair: pair });
    }
    if (/block\(height: -1\) \{ header/.test(text)) {
      return json({ block: { header: { hash: "00", height: Number(chain.height), timestamp: 1_798_761_600 + Number(chain.height) * 10 } } });
    }
    const height = /block\(height: (\d+)\) \{ transactions/.exec(text)?.[1];
    return height ? json({ block: { transactions: chain.receiptsIn(BigInt(height)).map(seen) } }) : null;
  }

  #propagate(sent: Sent): Reply {
    const tx: Omit<Transaction, "hash"> = {
      signer: sent.signer,
      nonce: BigInt(sent.nonce),
      gasLimit: BigInt(sent.gasLimit),
      gasPrice: BigInt(sent.gasPrice),
      deposit: BigInt(sent.deposit),
      contractId: sent.contractId,
      fnName: sent.fnName,
      data: sent.data,
    };
    try {
      return json({ hash: this.chain.propagate(tx) });
    } catch (error) {
      return json({ error: (error as Error).message }, 400);
    }
  }

  /** The Phase 0 escrow answers too, and is empty, because the recovery page always lists it. */
  async #read(id: string, fnName: string, args: Uint8Array): Promise<Reply | null> {
    const { chain } = this;
    if (id !== CONTRACT_ID && id !== PHASE0_CONTRACT_ID) return null;
    const current = id === CONTRACT_ID;
    const driver = await realDriver(current ? "phase1" : "phase0");
    const bytes = (body: Uint8Array): Reply => ({ status: 200, type: "application/octet-stream", body });
    switch (fnName) {
      case "get_status": {
        const status: EscrowStatus = {
          chainId: 2,
          contractId: id,
          refereePk: REFEREE,
          joinWindowBlocks: TIMING.joinWindow,
          settlementWindowBlocks: TIMING.maxGame + TIMING.verificationHold + TIMING.outageMargin,
          outageMarginBlocks: TIMING.outageMargin,
          paused: current && chain.paused,
          totalLockedLux: current ? chain.locked : 0n,
          matchCount: current ? BigInt(chain.matches.size) : 0n,
          maxStakeLux: current ? chain.maxStakeLux : 2n * DUSK,
          maxTotalLockedLux: current ? chain.maxTotalLockedLux : 20n * DUSK,
        };
        return bytes(statusBytes(driver, status));
      }
      case "get_match":
        return bytes(matchBytes(driver, (current && chain.matches.get(Buffer.from(args).toString("hex"))) || null));
      case "matches_with_funds":
        return current ? null : bytes(idListBytes([]));
      case "matches_with_funds_page": {
        if (!current) return null;
        const [account, after] = driver.decodeInputFn(fnName, args) as [string, number[]];
        const escrow = { driver: "phase1", matches: Object.fromEntries(chain.matches) } as Parameters<typeof fundsPage>[0];
        const { ids, next } = fundsPage(escrow, account, Buffer.from(after).toString("hex"));
        return bytes(pageBytes(ids, next));
      }
      default:
        return null;
    }
  }

  /** `total_locked_lux` the way everyone else gets it: over HTTP, through the real driver. */
  async totalLocked(): Promise<bigint> {
    const reply = await fetch(`${this.url}/on/contracts:${CONTRACT_ID}/get_status`, { method: "POST" });
    const driver = await realDriver("phase1");
    const status = driver.decodeOutputFn("get_status", new Uint8Array(await reply.arrayBuffer())) as { total_locked_lux: number | string };
    return BigInt(status.total_locked_lux);
  }
}
