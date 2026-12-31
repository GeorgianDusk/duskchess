/**
 * A test wallet. The page gets a provider that announces itself like the Dusk Wallet extension, and the real SDK in
 * the page finds it and talks to it. Everything that matters happens out here, where the page can't reach: which site
 * may see the account, what gets signed, and what is sent to the node.
 */
import { DUSK_ANNOUNCE_PROVIDER_EVENT, DUSK_REQUEST_PROVIDER_EVENT } from "@dusk-network/connect";
import type { BrowserContext } from "@playwright/test";
import type { Sent } from "./node.ts";
import { authPayload, sign } from "./signatures.ts";

const CHAIN = "dusk:2";
/** The node the web app is built for. The browser never reaches it: `player.ts` answers for it. */
export const PUBLIC_NODE = "https://testnet.nodes.dusk.network";

type Request = Readonly<{ method: string; params?: Record<string, unknown>; expected?: { account?: string; chainId?: string } }>;
type Answer = Readonly<{ ok: true; value: unknown } | { ok: false; code: number; message: string }>;

class Refusal extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class TestWallet {
  readonly account: string;
  readonly #nodeUrl: string;
  readonly #sites = new Set<string>();
  /** Everything the person was asked to approve, in order. */
  readonly approved: { method: string; origin: string; params: Record<string, unknown> }[] = [];

  constructor(account: string, nodeUrl: string) {
    this.account = account;
    this.#nodeUrl = nodeUrl;
  }

  /** Which contract functions this person has signed so far. */
  get signedCalls(): string[] {
    return this.approved.filter((a) => a.method === "dusk_sendTransaction").map((a) => String(a.params.fnName));
  }

  async installIn(context: BrowserContext): Promise<void> {
    await context.exposeBinding("__e2eWallet", async ({ frame }, request: Request): Promise<Answer> => {
      try {
        // As in the extension, the browser says which site is asking, and never the page.
        return { ok: true, value: await this.#handle(new URL(frame.url()).origin, request) };
      } catch (error) {
        return { ok: false, code: error instanceof Refusal ? error.code : -32_603, message: error instanceof Error ? error.message : String(error) };
      }
    });
    await context.addInitScript(announce, {
      chain: CHAIN,
      nodeUrl: PUBLIC_NODE,
      ask: DUSK_REQUEST_PROVIDER_EVENT,
      tell: DUSK_ANNOUNCE_PROVIDER_EVENT,
    });
  }

  async #handle(origin: string, { method, params = {}, expected }: Request): Promise<unknown> {
    const profiles = [{ profileId: "e2e", account: this.account }];
    const connected = this.#sites.has(origin);
    if (expected?.account !== undefined && expected.account !== this.account) throw new Refusal(4_900, "another account is selected");
    if (expected?.chainId !== undefined && expected.chainId !== CHAIN) throw new Refusal(4_900, "another chain is selected");
    switch (method) {
      case "dusk_getCapabilities":
        return {
          provider: "e2e",
          walletVersion: "0.0.0",
          chainId: CHAIN,
          nodeUrl: PUBLIC_NODE,
          methods: ["dusk_requestProfiles", "dusk_signAuth", "dusk_sendTransaction"],
          features: { signAuth: true, contractCallPrivacy: true },
        };
      case "dusk_chainId":
        return CHAIN;
      case "dusk_profiles":
        return connected ? profiles : [];
      case "dusk_requestProfiles":
        this.approved.push({ method, origin, params });
        this.#sites.add(origin);
        return profiles;
      case "dusk_signAuth":
        if (!connected) throw new Refusal(4_100, "this site isn't connected");
        this.approved.push({ method, origin, params });
        return this.#signAuth(origin, params);
      case "dusk_sendTransaction":
        if (!connected) throw new Refusal(4_100, "this site isn't connected");
        this.approved.push({ method, origin, params });
        return this.#send(params);
      default:
        throw new Refusal(4_200, `${method} isn't supported`);
    }
  }

  #signAuth(origin: string, params: Record<string, unknown>): unknown {
    const { statement, nonce, issuedAt, expiresAt } = params;
    // The wallet writes the address itself, so a login can't be collected by another site.
    const message = [
      "Dusk Connect SignAuth v1",
      `Account: ${this.account}`,
      `Statement: ${statement}`,
      `URI: ${origin}`,
      `Chain ID: ${CHAIN}`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
      `Expiration Time: ${expiresAt}`,
    ].join("\n");
    const signature = `0x${Buffer.from(sign(this.account, authPayload(this.account, message))).toString("hex")}`;
    return { account: this.account, origin, chainId: CHAIN, nonce, issuedAt, expiresAt, message, signature };
  }

  async #send(params: Record<string, unknown>): Promise<{ hash: string; nonce: string }> {
    const { kind, privacy, contractId, fnName, fnArgs, deposit = "0", amount, gas } = params as Record<string, string> & {
      gas: { limit: string; price: string };
    };
    if (kind !== "contract_call" || privacy !== "public" || amount !== undefined) throw new Refusal(-32_602, "only public contract calls");
    const post = async (path: string, body?: string): Promise<Record<string, unknown>> => {
      const reply = await fetch(`${this.#nodeUrl}/on/${path}`, { method: "POST", ...(body ? { body } : {}) });
      const answer = (await reply.json()) as Record<string, unknown>;
      if (!reply.ok) throw new Refusal(-32_603, `the node refused: ${String(answer.error)}`);
      return answer;
    };
    const nonce = String((await post(`account:${this.account}/status`)).next_nonce);
    const sent: Sent = {
      signer: this.account,
      nonce,
      gasLimit: gas.limit,
      gasPrice: gas.price,
      deposit,
      contractId: contractId!.replace(/^0x/, ""),
      fnName: fnName!,
      data: (fnArgs ?? "").replace(/^0x/, ""),
    };
    return { hash: String((await post("transactions/propagate", JSON.stringify(sent))).hash), nonce };
  }
}

/** Runs in the page before any of its own code. */
function announce({ chain, nodeUrl, ask, tell }: { chain: string; nodeUrl: string; ask: string; tell: string }): void {
  const wallet = (globalThis as unknown as { __e2eWallet(request: unknown): Promise<Answer> }).__e2eWallet;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let profiles: unknown[] = [];
  const provider = {
    isDusk: true,
    chainId: chain,
    node: { chainId: chain, nodeUrl },
    get profiles() {
      return profiles;
    },
    get isAuthorized() {
      return profiles.length > 0;
    },
    on: (event: string, handler: (payload: unknown) => void) => void listeners.set(event, (listeners.get(event) ?? new Set()).add(handler)),
    off: (event: string, handler: (payload: unknown) => void) => void listeners.get(event)?.delete(handler),
    async request(request: { method: string }): Promise<unknown> {
      const answer = await wallet(request);
      if (!answer.ok) throw Object.assign(new Error(answer.message), { code: answer.code });
      if (request.method === "dusk_profiles" || request.method === "dusk_requestProfiles") profiles = answer.value as unknown[];
      return answer.value;
    },
  };
  const info = { uuid: "e2e-wallet", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet.e2e" };
  const say = (): void => void window.dispatchEvent(new CustomEvent(tell, { detail: { info, provider } }));
  window.addEventListener(ask, say);
  say();
}
