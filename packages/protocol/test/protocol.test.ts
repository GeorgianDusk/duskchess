import { describe, expect, it } from "vitest";
import {
  authChallenge,
  authVerifyRequest,
  AVATAR_IDS,
  avatarId,
  healthResponse,
  inviteView,
  liveCard,
  matchRecordResponse,
  matchView,
  MAX_FRAME_BYTES,
  MAX_STAKE_LUX,
  normalizeInviteCode,
  parseClientMessage,
  profileUpdateRequest,
  seekCard,
  serverMessage,
  sessionResponse,
  TIME_CONTROL_NAMES,
  TIME_CONTROLS,
  timeControlOf,
  validateHandle,
  type ClientMessage,
  type MatchView,
  type SeekCard,
  type ServerMessage,
} from "../src/index.ts";

const ID = "3f2b8c1e-0f5a-4a56-9d6e-1c2b3a4d5e6f";
const MATCH = "00112233-4455-6677-8899-aabbccddeeff";
const HASH = "ab".repeat(32);
const CODE = "7K3MQ9XV2C";
const send = (t: string, d: unknown, extra: object = {}) => parseClientMessage(JSON.stringify({ v: 1, id: ID, t, d, ...extra }));
const seek = (change: object = {}) => ({ kind: "CASUAL", visibility: "PUBLIC", time: "3+0", side: "random", stakeLux: "0", ...change });

const CLIENT: { [T in ClientMessage["t"]]: unknown[] } = {
  ping: [{}],
  "lobby.subscribe": [{}],
  "seek.create": [
    ...TIME_CONTROL_NAMES.map((time) => seek({ time })),
    seek({ visibility: "PRIVATE", side: "white" }),
    seek({ kind: "STAKED", stakeLux: "1" }),
    ...[500_000_000n, 500_000_000_000n, 1_000_000_000_000n, MAX_STAKE_LUX].map((stakeLux) =>
      seek({ kind: "STAKED", stakeLux: String(stakeLux), side: "black" })
    ),
  ],
  "seek.cancel": [{ seekId: ID }],
  "seek.join": [{ seekId: ID }, { code: CODE }],
  "match.ready_check": [{ matchId: MATCH, ready: true }, { matchId: MATCH, ready: false }],
  "match.escrow_tx": [
    { matchId: MATCH, fn: "create_match", submission: "sent", txHash: HASH },
    { matchId: MATCH, fn: "join_match", submission: "unknown", txHash: null },
    { matchId: MATCH, fn: "join_match", submission: "not_sent", txHash: null },
  ],
  "match.state": [{ matchId: MATCH }],
  "match.move": [
    { matchId: MATCH, ply: 1, uci: "e2e4", clientMoveId: ID },
    { matchId: MATCH, ply: 600, uci: "a7a8q", clientMoveId: ID },
  ],
  "match.resign": [{ matchId: MATCH }],
  "match.draw_offer": ["offer", "accept", "decline"].map((action) => ({ matchId: MATCH, action })),
  "spectate.subscribe": [{ matchId: MATCH }],
};
const clientCases = Object.entries(CLIENT).flatMap(([t, all]) => all.map((d) => [t, d] as const));

describe("client messages", () => {
  it("knows exactly the five locked time controls", () => {
    expect(TIME_CONTROLS).toEqual({
      "1+0": { baseMs: 60_000, incrementMs: 0 },
      "2+1": { baseMs: 120_000, incrementMs: 1_000 },
      "3+0": { baseMs: 180_000, incrementMs: 0 },
      "5+0": { baseMs: 300_000, incrementMs: 0 },
      "10+0": { baseMs: 600_000, incrementMs: 0 },
    });
    for (const name of TIME_CONTROL_NAMES) {
      expect(timeControlOf(TIME_CONTROLS[name].baseMs, TIME_CONTROLS[name].incrementMs)).toBe(name);
    }
    expect(() => timeControlOf(60_000, 1_000)).toThrow(RangeError);
  });

  it.each(clientCases)("%s accepts %j", (t, d) => {
    expect(send(t, d)).toEqual({ ok: true, message: { v: 1, id: ID, t, d } });
  });

  it.each(clientCases)("%s refuses an unknown field in %j", (t, d) => {
    expect(send(t, { ...(d as object), extra: 1 })).toMatchObject({ ok: false, id: ID });
    expect(send(t, d, { extra: 1 })).toMatchObject({ ok: false, id: ID });
  });

  it.each(clientCases)("%s refuses %j with any one field missing", (t, d) => {
    for (const key of Object.keys(d as object)) {
      const { [key]: _, ...rest } = d as Record<string, unknown>;
      expect(send(t, rest).ok).toBe(false);
    }
  });

  it.each<[string, string, unknown]>([
    ["a time control that isn't offered", "seek.create", seek({ time: "3+2" })],
    ["15+10", "seek.create", seek({ time: "15+10" })],
    ["a raw clock", "seek.create", seek({ time: 180_000 })],
    ["a stake on a casual table", "seek.create", seek({ stakeLux: "1" })],
    ["a staked table without a stake", "seek.create", seek({ kind: "STAKED" })],
    ["one LUX over the limit", "seek.create", seek({ kind: "STAKED", stakeLux: String(MAX_STAKE_LUX + 1n) })],
    ["a stake as a number", "seek.create", seek({ kind: "STAKED", stakeLux: 1 })],
    ["a stake with a leading zero", "seek.create", seek({ kind: "STAKED", stakeLux: "01" })],
    ["a negative stake", "seek.create", seek({ kind: "STAKED", stakeLux: "-1" })],
    ["a stake in scientific notation", "seek.create", seek({ kind: "STAKED", stakeLux: "1e9" })],
    ["an uppercase side", "seek.create", seek({ side: "WHITE" })],
    ["a seek ID that isn't a UUID", "seek.join", { seekId: "1" }],
    ["a UUID with a stray character", "seek.join", { seekId: `${ID}0` }],
    ["both a seek ID and a code", "seek.join", { seekId: ID, code: CODE }],
    ["a code with the letter I", "seek.join", { code: "7K3MQ9XV2I" }],
    ["a code that is too short", "seek.join", { code: "7K3MQ9XV2" }],
    ["ply 0", "match.move", { matchId: MATCH, ply: 0, uci: "e2e4", clientMoveId: ID }],
    ["ply 601", "match.move", { matchId: MATCH, ply: 601, uci: "e2e4", clientMoveId: ID }],
    ["half a ply", "match.move", { matchId: MATCH, ply: 1.5, uci: "e2e4", clientMoveId: ID }],
    ["SAN instead of UCI", "match.move", { matchId: MATCH, ply: 1, uci: "Nf3", clientMoveId: ID }],
    ["a null move", "match.move", { matchId: MATCH, ply: 1, uci: "0000", clientMoveId: ID }],
    ["promotion to a king", "match.move", { matchId: MATCH, ply: 1, uci: "a7a8k", clientMoveId: ID }],
    ["a move with a line break", "match.move", { matchId: MATCH, ply: 1, uci: "e2e4\n", clientMoveId: ID }],
    ["a client clock", "match.move", { matchId: MATCH, ply: 1, uci: "e2e4", clientMoveId: ID, elapsedMs: 5 }],
    ["a bad move ID", "match.move", { matchId: MATCH, ply: 1, uci: "e2e4", clientMoveId: "again" }],
    ["a short transaction hash", "match.escrow_tx", { matchId: MATCH, fn: "join_match", submission: "sent", txHash: "ab" }],
    ["another contract function", "match.escrow_tx", { matchId: MATCH, fn: "settle", submission: "sent", txHash: HASH }],
    ["an unknown type", "match.takeback", { matchId: MATCH }],
    ["a type from the server", "ack", {}],
  ])("refuse %s", (_, t, d) => {
    expect(send(t, d)).toMatchObject({ ok: false, id: ID });
  });

  it("take a ping that says nothing, and no other kind", () => {
    expect(send("ping", {})).toEqual({ ok: true, message: { v: 1, id: ID, t: "ping", d: {} } });
    for (const d of [undefined, null, "", { at: 1 }]) expect(send("ping", d)).toMatchObject({ ok: false, id: ID });
  });

  it("refuse another version, a missing ID and a bad ID", () => {
    expect(send("lobby.subscribe", {}, { v: 2 })).toMatchObject({ ok: false, id: ID });
    expect(send("lobby.subscribe", {}, { id: undefined })).toMatchObject({ ok: false, id: null });
    expect(send("lobby.subscribe", {}, { id: "x" })).toMatchObject({ ok: false, id: null });
  });

  it("refuse everything that isn't a JSON object", () => {
    for (const text of ["", "{", "null", "[]", "1", '"x"', "{}", '{"__proto__":{"v":1}}']) {
      expect(parseClientMessage(text)).toMatchObject({ ok: false, id: null });
    }
  });

  it("measure the 4 KB limit in bytes", () => {
    const base = JSON.stringify({ v: 1, id: ID, t: "lobby.subscribe", d: {} });
    expect(parseClientMessage(base.padEnd(MAX_FRAME_BYTES))).toMatchObject({ ok: true });
    expect(parseClientMessage(base.padEnd(MAX_FRAME_BYTES + 1))).toMatchObject({ ok: false, reason: /4 KB/ });
    expect(parseClientMessage(base + "€".repeat(1_400))).toMatchObject({ ok: false, reason: /4 KB/ });
  });

  it("lowercase UUIDs, and transaction hashes with or without 0x", () => {
    expect(send("seek.cancel", { seekId: ID.toUpperCase() })).toMatchObject({ message: { d: { seekId: ID } } });
    const tx = { matchId: MATCH, fn: "join_match", submission: "sent", txHash: `0x${HASH.toUpperCase()}` };
    expect(send("match.escrow_tx", tx)).toMatchObject({ message: { d: { txHash: HASH } } });
  });
});

it("reads invite codes as people type them", () => {
  expect(normalizeInviteCode(" 7k3mq-9xv2c ")).toBe(CODE);
  expect(normalizeInviteCode("oil0000000")).toBe("0110000000");
  for (const bad of ["", "7K3MQ9XV2", "7K3MQ9XV2CC", "7K3MQ9XV2U", "../../etc/"]) expect(normalizeInviteCode(bad)).toBeNull();
});

const card: SeekCard = {
  seekId: ID, code: CODE, version: 1, handle: "Guest 4821", pinned: false,
  kind: "CASUAL", time: "10+0", side: "random", stakeLux: "0", expiresAt: 1_798_761_600_000,
};
const view: MatchView = {
  matchId: MATCH, phase: "LIVE", you: "white", white: "Guest 1", black: "Guest 2", kind: "STAKED", time: "5+0",
  startFen: "x", ply: 1, moves: [{ uci: "e2e4", san: "e4", elapsedMs: 5 }], clocks: { white: 1, black: 2, running: null },
  drawOffer: "black", opponentOnline: true, pausedByServer: false, readyDeadline: null, ready: { white: true, black: true },
  end: { result: 1, termination: 13, gameHash: HASH },
  escrow: {
    contractId: HASH, escrowMatchId: HASH, salt: HASH, opponentAccount: "abc", creator: "white", stakeLux: "1",
    state: "FUNDED", settlementDeadline: 5_252_517,
    settlement: { step: "HOLD", outcome: null, gameHash: HASH, verifySignature: "sig", settleSignature: null },
  },
};
const live = { matchId: MATCH, white: "Guest 1", black: "Guest 2", time: "1+0", kind: "CASUAL", fen: "x", delaySeconds: 30 } as const;

describe("profiles", () => {
  it("allows exactly the five presets or an explicit reset", () => {
    expect(AVATAR_IDS).toEqual(["elf", "dwarf", "wizard", "halfling", "ent"]);
    for (const avatar of [...AVATAR_IDS, null]) {
      expect(avatarId.safeParse(avatar).success).toBe(avatar !== null);
      const request = { handle: "Rook", avatar };
      expect(profileUpdateRequest.parse(request)).toEqual(request);
    }
  });

  it("keeps request shape and raw length separate from display name rules", () => {
    for (const handle of ["a", "x".repeat(32)]) expect(profileUpdateRequest.safeParse({ handle, avatar: null }).success).toBe(true);
    for (const change of [{ handle: "" }, { handle: "x".repeat(33) }, { handle: null }, { avatar: "Elf" }, { avatar: 1 }, { account: "George" }]) {
      expect(profileUpdateRequest.safeParse({ handle: "Rook", avatar: null, ...change }).success).toBe(false);
    }
    expect(profileUpdateRequest.safeParse({ handle: "Rook" }).success).toBe(false);
    expect(profileUpdateRequest.safeParse({ avatar: null }).success).toBe(false);
  });

  it.each(["1z9", "a".repeat(20), "  Sky_Warden-7  ", "\tRed Rook\n", "a b", "A__B", "George2", "Scunthorpe"])(
    "trims and preserves %j", (raw) => {
      expect(validateHandle(raw)).toEqual({ ok: true, handle: raw.trim() });
    }
  );

  it.each(["", "  ", " ab ", "z".repeat(21), "-King", "Queen_", "A  B", "a\tb", "a\nb", "x\0y", "<b>", "x.y", "Róok", "R\u043eok", "a\u200bb", "a\u202eb"])(
    "rejects invalid spelling %j", (raw) => {
      expect(validateHandle(raw)).toEqual({ ok: false, reason: expect.any(String) });
    }
  );

  it.each(["DuSk", "D_u-sk Chess", "chessdusk", "ChEsS_Du-sk", "aD m-in", "moderator", "REFEREE", "offi_cial", "foundation", "suPPort", "System"])(
    "reserves %j even for George", (raw) => {
      expect(validateHandle(raw, { allowGeorge: true }).ok).toBe(false);
    }
  );

  it("only exempts George from his own reserved name", () => {
    for (const handle of ["George", "g_e-O RgE"]) {
      expect(validateHandle(handle).ok).toBe(false);
      expect(validateHandle(handle, { allowGeorge: false }).ok).toBe(false);
      expect(validateHandle(handle, { allowGeorge: true })).toEqual({ ok: true, handle });
    }
  });

  it("checks whole words and collapsed spellings without matching substrings", () => {
    for (const raw of ["SHIT", "Rook-FuCk", "f_u c-k", "king_shit_2", "Fag-got"]) expect(validateHandle(raw).ok).toBe(false);
    expect(validateHandle("Dickinson").ok).toBe(true);
  });

  it("accepts absent, null and preset avatars on every view, rejecting unknown ones", () => {
    const session = { handle: "Rook", account: null, activeMatchId: null, openSeek: null };
    const { pinned: _pinned, version: _version, ...invite } = card;
    for (const [schema, data] of [[sessionResponse, session], [seekCard, card], [inviteView, { ...invite, status: "OPEN" }]] as const) {
      expect(schema.parse(data)).toEqual(data);
      for (const avatar of [null, "wizard"]) expect(schema.parse({ ...data, avatar })).toEqual({ ...data, avatar });
      expect(schema.safeParse({ ...data, avatar: "dragon" }).success).toBe(false);
    }
    for (const [schema, data] of [[liveCard, live], [matchView, view]] as const) {
      expect(schema.parse(data)).toEqual(data);
      const both = { ...data, whiteAvatar: "ent", blackAvatar: null };
      expect(schema.parse(both)).toEqual(both);
      for (const key of ["whiteAvatar", "blackAvatar"]) expect(schema.safeParse({ ...data, [key]: "other" }).success).toBe(false);
    }
  });
});

describe("server messages", () => {
  const all: ServerMessage[] = [
    { v: 1, t: "ack", id: ID, d: {} },
    { v: 1, t: "ack", id: ID, d: { seekId: ID, code: CODE } },
    { v: 1, t: "error", id: null, d: { code: "RATE_LIMITED", retryAfterMs: 5 } },
    { v: 1, t: "lobby.snapshot", seq: 1, d: { seeks: [card], live: [live], george: { state: "open", seek: { ...card, pinned: true } }, publicStakedEnabled: false } },
    { v: 1, t: "lobby.snapshot", seq: 1, d: { seeks: [card], live: [], george: { state: "away" }, publicStakedEnabled: false, openSeek: { seekId: ID, code: CODE } } },
    { v: 1, t: "lobby.snapshot", seq: 2, d: { seeks: [], live: [], george: { state: "away" }, publicStakedEnabled: false, openSeek: null } },
    { v: 1, t: "lobby.seek.upsert", seq: 2, d: card },
    { v: 1, t: "lobby.seek.remove", seq: 3, d: { seekId: ID, version: 2 } },
    { v: 1, t: "lobby.live", seq: 4, d: { live: [], george: { state: "playing", matchId: MATCH } } },
    { v: 1, t: "match.ready_check", seq: 1, d: { matchId: MATCH, deadline: 5, stakeLux: "1", time: "2+1" } },
    { v: 1, t: "match.state", seq: 2, d: view },
    { v: 1, t: "match.state", seq: 2, d: { ...view, end: null, escrow: null } },
    { v: 1, t: "match.move", seq: 3, d: { matchId: MATCH, ply: 1, uci: "e2e4", san: "e4", elapsedMs: 5, clocks: { white: 1, black: 2, running: "black" } } },
    { v: 1, t: "match.draw_offer", seq: 4, d: { matchId: MATCH, by: "white", action: "lapsed" } },
    { v: 1, t: "spectate.state", seq: 1, d: { matchId: MATCH, delaySeconds: 60, fen: "x", lastUci: null, clocks: { white: 1, black: 2 }, end: null } },
  ];

  it.each(all.map((message) => [message.t, message] as const))("%s passes, and not with an extra field", (_, message) => {
    expect(serverMessage.parse(message)).toEqual(message);
    expect(serverMessage.safeParse({ ...message, extra: 1 }).success).toBe(false);
    expect(serverMessage.safeParse({ ...message, d: { ...message.d, extra: 1 } }).success).toBe(false);
  });

  it("may say the agreed stake and the time left for a first move, and are complete without them", () => {
    const parse = (d: object) => serverMessage.safeParse({ v: 1, t: "match.state", seq: 1, d: { ...view, ...d } });
    // An older server sends neither, and the type lets fixtures leave them out.
    expect(Object.keys(view)).not.toContain("readyStakeLux");
    expect(parse({}).success).toBe(true);
    expect(parse({ readyStakeLux: null, firstMoveLeftMs: null }).success).toBe(true);
    const full = parse({ readyStakeLux: "1000000000", firstMoveLeftMs: 12_345 });
    expect(full.success && full.data.d).toMatchObject({ readyStakeLux: "1000000000", firstMoveLeftMs: 12_345 });
    for (const bad of [{ readyStakeLux: 1 }, { readyStakeLux: "01" }, { firstMoveLeftMs: -1 }, { firstMoveLeftMs: 0.5 }, { firstMoveLeftMs: "5" }]) {
      expect(parse(bad).success).toBe(false);
    }
  });

  it("can't carry a delay under 30 s, seq 0 or an unknown error", () => {
    expect(serverMessage.safeParse({ v: 1, t: "lobby.live", seq: 1, d: { live: [{ ...live, delaySeconds: 0 }], george: { state: "away" } } }).success).toBe(false);
    expect(serverMessage.safeParse({ v: 1, t: "lobby.seek.upsert", seq: 0, d: card }).success).toBe(false);
    expect(serverMessage.safeParse({ v: 1, t: "error", id: null, d: { code: "OOPS" } }).success).toBe(false);
  });
});

describe("HTTP bodies", () => {
  it("accept what the server sends", () => {
    sessionResponse.parse({ handle: "Guest 1", account: null, activeMatchId: null, openSeek: { seekId: ID, code: CODE } });
    inviteView.parse({ seekId: ID, code: CODE, status: "OPEN", handle: "Guest 1", kind: "CASUAL", time: "1+0", side: "white", stakeLux: "0", expiresAt: 1 });
    matchRecordResponse.parse({ matchId: MATCH, record: "AAAA", gameHash: HASH, pgn: "*" });
    const health = { ok: true, database: "ok", engine: "ok", signer: "not configured", node: "ok" };
    healthResponse.parse(health);
    healthResponse.parse({ ...health, relayer: { enabled: true, callsToday: 3, callsPerDay: 200 } });
    authChallenge.parse({
      domain: "duskchess.test", uri: "https://duskchess.test", chainId: "dusk:2", nonce: "n", statement: "s",
      issuedAt: "2027-01-01T00:00:00.000Z", expiresAt: "2027-01-01T00:05:00.000Z",
    });
  });

  it("refuse a login with an unknown field, a short account or a huge message", () => {
    const login = { account: "2".repeat(130), message: "m", signature: "s" };
    expect(authVerifyRequest.safeParse(login).success).toBe(true);
    for (const change of [{ admin: true }, { account: "short" }, { account: "0".repeat(130) }, { message: "m".repeat(2_049) }, { message: "" }]) {
      expect(authVerifyRequest.safeParse({ ...login, ...change }).success).toBe(false);
    }
  });
});
