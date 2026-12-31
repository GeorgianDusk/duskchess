/** The game server's HTTP routes (§3.5). Every answer is checked before anything uses it. */
import {
  authChallenge,
  httpError,
  inviteView,
  matchRecordResponse,
  reportResponse,
  sessionResponse,
  type AuthChallenge,
  type AuthVerifyRequest,
  type HttpError,
  type InviteView,
  type MatchRecordResponse,
  type ProfileUpdateRequest,
  type ReportResponse,
  type SessionResponse,
} from "@duskchess/protocol";

export type ApiErrorCode = HttpError["error"] | "OFFLINE" | "UNREADABLE";

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly code: ApiErrorCode;
  readonly retryAfterMs: number | null;
  constructor(code: ApiErrorCode, retryAfterMs: number | null = null) {
    super(API_MESSAGES[code]);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const API_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  BAD_REQUEST: "The server couldn’t read that request. Reload the page and try again.",
  BAD_ORIGIN: "This copy of the site isn’t allowed to use the game server.",
  NO_SESSION: "Your session ended. Reload the page to start a new one.",
  NOT_FOUND: "There is nothing at this address.",
  NOT_ENDED: "That game isn’t over yet.",
  NOT_YOURS: "Only the two players of that game can do this.",
  ALREADY_IN_MATCH: "Finish your current game first.",
  LOGIN_REFUSED: "The server couldn’t confirm that signature. Sign in again.",
  LOGIN_UNAVAILABLE: "Wallet sign-in isn’t available right now. Casual games still work.",
  RATE_LIMITED: "That was too many tries. Wait a few seconds.",
  INTERNAL: "The server had a problem. Try again in a moment.",
  OFFLINE: "The game server isn’t answering. Check your connection.",
  UNREADABLE: "The server answered with something this page doesn’t know. Reload the page.",
};

export type Api = Readonly<{
  session(): Promise<SessionResponse>;
  challenge(): Promise<AuthChallenge>;
  verify(login: AuthVerifyRequest): Promise<SessionResponse>;
  updateProfile(body: ProfileUpdateRequest): Promise<SessionResponse>;
  invite(code: string): Promise<InviteView>;
  record(matchId: string): Promise<MatchRecordResponse>;
  report(matchId: string): Promise<ReportResponse>;
}>;

type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

export function createApi(root: URL, fetchImpl: typeof fetch = (...args) => fetch(...args)): Api {
  async function call<T>(schema: Schema<T>, method: "GET" | "POST" | "PATCH", path: string, body?: object): Promise<T> {
    let reply: Response;
    try {
      reply = await fetchImpl(new URL(path, root), {
        method,
        credentials: "same-origin",
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiError("OFFLINE");
    }
    const answer: unknown = await reply.json().catch(() => null);
    if (!reply.ok) {
      const known = httpError.safeParse(answer);
      if (known.success) throw new ApiError(known.data.error, known.data.retryAfterMs ?? null);
      throw new ApiError(reply.status >= 500 ? "OFFLINE" : "UNREADABLE");
    }
    const parsed = schema.safeParse(answer);
    if (!parsed.success) throw new ApiError("UNREADABLE");
    return parsed.data;
  }
  return {
    session: () => call(sessionResponse, "POST", "api/session"),
    challenge: () => call(authChallenge, "GET", "api/auth/challenge"),
    verify: (login) => call(sessionResponse, "POST", "api/auth/verify", login),
    updateProfile: (body) => call(sessionResponse, "PATCH", "api/profile", body),
    invite: (code) => call(inviteView, "GET", `api/invite/${encodeURIComponent(code)}`),
    record: (matchId) => call(matchRecordResponse, "GET", `api/matches/${matchId}/record`),
    report: (matchId) => call(reportResponse, "POST", `api/matches/${matchId}/report`),
  };
}
