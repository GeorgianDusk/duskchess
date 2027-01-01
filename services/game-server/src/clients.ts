/** The three programs beside this one: the signer and the engine worker over HTTP, `chain-helper` as a child process. */
import { analyzeResponse, type AnalyzeRequest, type AnalyzeResponse } from "@duskchess/protocol/engine";
import { execFile } from "node:child_process";
import { z } from "zod";
import type { SignatureVerifier } from "./auth.ts";
import type { Chain, EscrowCall, OutcomeName } from "./chain.ts";
import { Mutex, Semaphore } from "./clock.ts";

const signed = z.object({ gameHash: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{40,70}$/) });
const signerStatus = z.object({
  refereePk: z.string(),
  contractId: z.string().regex(/^[0-9a-f]{64}$/),
  journalEntries: z.int().nonnegative(),
  journalHead: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  nodeTip: z.int().nonnegative(),
  /** What our token may do. A token for monitoring can ask how the signer is, and sign nothing. */
  role: z.enum(["signer", "status"]).optional(),
});
export type Signed = z.infer<typeof signed>;
export type SignerStatus = z.infer<typeof signerStatus>;

/** The referee. It gets the whole record and never a hash, and it decides for itself what it will sign. */
export type Signer = Readonly<{
  verify(matchId: string, record: Uint8Array): Promise<Signed>;
  settle(matchId: string, record: Uint8Array, outcome: OutcomeName): Promise<Signed>;
  status(): Promise<SignerStatus>;
}>;

/** The signer is there and said no. */
export class SignerError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`the signer answered ${status}`);
    this.status = status;
  }
}

const timeoutSignal = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms);

/** Both chain SDK clients use this transport. Preserve their own per-request cancellation as well. */
export const chainFetch = (shutdown: AbortSignal): typeof fetch => (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
  return fetch(input, { ...init, signal: signal ? AbortSignal.any([signal, shutdown]) : shutdown });
};

export function signerClient(url: string, token: string, signal?: AbortSignal): Signer {
  const call = async (path: string, body?: object): Promise<unknown> => {
    const reply = await fetch(new URL(path, url), {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: timeoutSignal(45_000, signal),
      redirect: "error",
    });
    if (!reply.ok) throw new SignerError(reply.status);
    return reply.json();
  };
  const base64 = (record: Uint8Array): string => Buffer.from(record).toString("base64");
  return {
    verify: async (matchId, record) => signed.parse(await call("/v1/verify", { matchId, record: base64(record) })),
    settle: async (matchId, record, outcome) => signed.parse(await call("/v1/settle", { matchId, record: base64(record), outcome })),
    status: async () => signerStatus.parse(await call("/v1/status")),
  };
}

export type Engine = Readonly<{
  analyze(request: AnalyzeRequest): Promise<AnalyzeResponse>;
  /** Resolves when the engine answered, and rejects otherwise. */
  health(): Promise<void>;
}>;

export function engineClient(url: string, token: string | null = null, signal?: AbortSignal): Engine {
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  return {
    async analyze(request) {
      const reply = await fetch(new URL("/v1/analyze", url), {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(request),
        // Longer than the worker's own limit, so normally the worker gives up first and says why.
        signal: timeoutSignal(120_000, signal),
        redirect: "error",
      });
      if (!reply.ok) throw new Error(`the engine worker answered ${reply.status}`);
      return analyzeResponse.parse(await reply.json());
    },
    async health() {
      const reply = await fetch(new URL("/healthz", url), { headers: auth, signal: timeoutSignal(15_000, signal), redirect: "error" });
      if (!reply.ok) throw new Error(`the engine worker answered ${reply.status}`);
    },
  };
}

/** A transaction on its way. The nonce is null if whoever sent it doesn't say. */
export type Submitted = Readonly<{ txHash: string; nonce: bigint | null }>;
export type Relayer = Readonly<{
  /**
   * Sends one of the four calls anybody may make, paid by the gas account. `lost` says that an earlier transaction for
   * this call never reached a block.
   */
  submit(call: Exclude<EscrowCall, { fn: "create_match" }>, options?: Readonly<{ lost?: boolean }>): Promise<Submitted>;
  /** An earlier process used this nonce for a transaction that may still be waiting. */
  taken(nonce: bigint): void;
}>;
const submitted = z.object({
  txHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** A nonce has 64 bits, so the helper writes it as text. Older ones wrote a number. */
  nonce: z.union([z.string().regex(/^\d{1,20}$/), z.int().nonnegative()]).transform(BigInt).optional(),
});

/** Arguments in front of the helper's own, for a build that needs a launcher such as `wsl`. */
export type HelperCommand = Readonly<{ bin: string; args: readonly string[] }>;

function runHelper(
  { bin, args: launch }: HelperCommand,
  args: readonly string[],
  signal?: AbortSignal
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, [...launch, ...args], { timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

/** Each check is a process of its own, and logins come from strangers. */
const MAX_VERIFICATIONS = 4;

export const helperVerifier = (helper: HelperCommand, signal?: AbortSignal): SignatureVerifier => {
  const places = new Semaphore(MAX_VERIFICATIONS);
  return async ({ account, payloadHex, signatureHex }) => {
    const { code, stdout, stderr } = await places.run(() =>
      runHelper(helper, ["verify-auth", "--account", account, "--message-hex", payloadHex, "--signature-hex", signatureHex], signal)
    );
    if (code === 0) return z.object({ ok: z.literal(true) }).safeParse(JSON.parse(stdout)).success;
    // Exit 1 with an answer is a refused signature. Anything else is a broken helper, and that isn't a verdict.
    if (code === 1 && stdout.trim() === '{"ok":false}') return false;
    throw new Error(`chain-helper verify-auth failed (${code}): ${stderr.trim()}`);
  };
};

export function helperRelayer(helper: HelperCommand, nodeUrl: string, chain: Pick<Chain, "contractId" | "encode">, signal?: AbortSignal): Relayer {
  // One at a time, so two transactions can't take the same nonce.
  const queue = new Mutex();
  // The node counts only what is in a block, so it offers the nonce of a transaction that is still waiting once more.
  let nextMinNonce = 0n;
  const taken = (nonce: bigint): void => {
    if (nonce >= nextMinNonce) nextMinNonce = nonce + 1n;
  };
  return {
    taken,
    submit: (call, { lost = false } = {}) =>
      queue.run(async () => {
        if (signal?.aborted) throw new Error("relayer shutting down");
        // A lost transaction leaves its nonce unused, and everything after it would wait for that one forever. So this
        // one takes whatever the node says is next.
        const minNonce = lost ? 0n : nextMinNonce;
        const argsHex = await chain.encode(call);
        if (signal?.aborted) throw new Error("relayer shutting down");
        // Once a transaction submission starts, let `chain-helper` finish (bounded by its 60 s timeout)
        // rather than killing it mid-broadcast and losing the tx hash and nonce.
        const { code, stdout, stderr } = await runHelper(helper, [
          "submit",
          "--node-url",
          nodeUrl,
          "--contract-id",
          chain.contractId,
          "--fn",
          call.fn,
          "--args-hex",
          argsHex,
          ...(minNonce > 0n ? ["--min-nonce", String(minNonce)] : []),
        ]);
        if (code !== 0) throw new Error(`chain-helper submit ${call.fn} failed (${code}): ${stderr.trim()}`);
        const { txHash, nonce = null } = submitted.parse(JSON.parse(stdout));
        if (nonce !== null) taken(nonce);
        return { txHash, nonce };
      }),
  };
}
