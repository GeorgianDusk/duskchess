/** Every statement the server runs, one function each. Nothing outside this file writes SQL. */
import { validateHandle, type AvatarId, type ErrorCode } from "@duskchess/protocol";
import { randomBytes, randomInt } from "node:crypto";
import { transaction, uniqueViolation, within, type Db, type Queryable, type Tx } from "./db.ts";
import { MAX_OUTAGE_MS, STANDARD_FEN, type Color, type GameEnd, type PreparedMove } from "./rules.ts";

/** Rolls the transaction back and answers the client with this code. */
export class Refused extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Another process owns the live games now. This one must stop. */
export class FencedError extends Error {
  override readonly name = "FencedError";
}

export type SessionRow = {
  id: string;
  handle: string;
  avatar: AvatarId | null;
  account: string | null;
  active_match_id: string | null;
};
export type SeekRow = {
  id: string;
  code: string;
  kind: "CASUAL" | "STAKED";
  visibility: "PUBLIC" | "PRIVATE";
  pinned: boolean;
  status: "OPEN" | "MATCHED" | "CANCELLED" | "EXPIRED";
  creator_session_id: string;
  creator_account: string | null;
  creator_side: "WHITE" | "BLACK" | "RANDOM";
  base_ms: number;
  increment_ms: number;
  stake_lux: string;
  version: number;
  expires_at: Date;
};
export type SeekWithHandle = SeekRow & Pick<SessionRow, "handle" | "avatar">;
export type MatchRow = {
  id: string;
  seek_id: string;
  kind: "CASUAL" | "STAKED";
  base_ms: number;
  increment_ms: number;
  start_fen: string;
  white_session_id: string;
  black_session_id: string;
  white_account: string | null;
  black_account: string | null;
  phase: "READY_CHECK" | "FUNDING" | "LIVE" | "ENDED" | "ABORTED";
  ready_deadline: Date | null;
  white_ready: boolean;
  black_ready: boolean;
  owner_epoch: string;
  ply: number;
  white_ms: number;
  black_ms: number;
  started_at: Date | null;
  ended_at: Date | null;
  result: 1 | 2 | 3 | 4 | null;
  termination: number | null;
  transcript: Buffer | null;
  game_hash: Buffer | null;
  created_at: Date;
  white_draw_offers: number;
  black_draw_offers: number;
  outage_abort: boolean;
};
export type FullMatch = MatchRow & {
  white_handle: string;
  black_handle: string;
  white_avatar: AvatarId | null;
  black_avatar: AvatarId | null;
  creator_session_id: string;
  stake_lux: string;
  visibility: "PUBLIC" | "PRIVATE";
};
export type MoveRow = {
  ply: number;
  uci: string;
  san: string;
  elapsed_ms: number;
  clock_ms: number;
  client_move_id: string;
  received_at: Date;
};
export type BindingRow = {
  match_id: string;
  contract_id: Buffer;
  escrow_match_id: Buffer;
  salt: Buffer;
  creator_account: string;
  opponent_account: string;
  creator_side: "White" | "Black";
  stake_lux: string;
  create_tx: Buffer | null;
  seen_on_chain_at: Date | null;
  join_tx: Buffer | null;
  state: "AWAITING_CREATE" | "AWAITING_JOIN" | "FUNDED" | "ABANDONED";
  funded_height: string | null;
  settlement_deadline: string | null;
  updated_at: Date;
};
export type JobStep = "SIGN_VERIFY" | "SUBMIT_VERIFY" | "HOLD" | "SIGN_SETTLE" | "SUBMIT_SETTLE" | "PAYOUT" | "DONE" | "EXPIRED";
export type JobRow = {
  match_id: string;
  step: JobStep;
  game_hash: Buffer;
  outcome: 1 | 2 | 3 | 4 | null;
  verify_sig: string | null;
  settle_sig: string | null;
  verify_tx: Buffer | null;
  settle_tx: Buffer | null;
  hold_until: Date | null;
  review_cutoff: string;
  attempts: number;
  lease_until: Date | null;
  last_error: string | null;
};
export type ReportRow = {
  match_id: string;
  status: "QUEUED" | "RUNNING" | "CLEAR" | "INSUFFICIENT_DATA" | "FLAGGED" | "FAILED";
  user_reports: number;
  decision: "AUTO_CLEAR" | "MANUAL_CLEAR" | "MANUAL_VOID" | "TIMEOUT_VOID" | null;
  attempts: number;
};

const one = async <R extends object>(db: Queryable, sql: string, params: unknown[] = []): Promise<R | null> =>
  ((await db.query(sql, params)).rows[0] as R | undefined) ?? null;
const all = async <R extends object>(db: Queryable, sql: string, params: unknown[] = []): Promise<R[]> =>
  (await db.query(sql, params)).rows as R[];

// ---------------------------------------------------------------- ownership

/** Raises the epoch and takes over every running game. `downMs` is how long no server was alive. */
export const takeOver = (db: Db, maxOutageMs = MAX_OUTAGE_MS): Promise<{ epoch: bigint; downMs: number }> =>
  transaction(db, async (tx) => {
    const epoch = BigInt((await one<{ epoch: string }>(tx, "UPDATE server_epoch SET epoch = epoch + 1 RETURNING epoch"))!.epoch);
    const beat = await one<{ down: string }>(
      tx,
      "SELECT GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - alive_at) * 1000)::bigint AS down FROM server_heartbeat"
    );
    const downMs = Number(beat!.down);
    // Persist the prolonged-outage abort decision atomically with ownership transfer so a failed startup
    // cannot erase evidence of an outage longer than `maxOutageMs` for the next process.
    await tx.query(
      `UPDATE matches
          SET owner_epoch = $1,
              outage_abort = outage_abort OR (phase = 'LIVE' AND $2::bigint > $3::bigint)
        WHERE phase IN ('READY_CHECK','FUNDING','LIVE')`,
      [epoch, downMs, maxOutageMs]
    );
    // Transfer epoch ownership without advancing `alive_at` until the new process actually listens,
    // so repeated short failed boots still accumulate downtime past `maxOutageMs`.
    await tx.query("UPDATE server_heartbeat SET epoch = $1", [epoch]);
    return { epoch, downMs };
  });

/** The first heartbeat must not erase the evidence for an abort if recovery crashes before storing results. */
export const recordListening = (db: Db, epoch: bigint, elapsedDownMs: number): Promise<number | null> =>
  transaction(db, async (tx) => {
    if (!(await one(tx, "SELECT 1 FROM server_epoch WHERE epoch = $1 FOR SHARE", [epoch]))) return null;
    const beat = await one<{ down: string }>(
      tx,
      `WITH previous AS (SELECT alive_at FROM server_heartbeat WHERE epoch = $1 FOR UPDATE)
       UPDATE server_heartbeat h SET alive_at = clock_timestamp() FROM previous
        WHERE h.epoch = $1
        RETURNING GREATEST($2::bigint, (EXTRACT(EPOCH FROM h.alive_at - previous.alive_at) * 1000)::bigint) AS down`,
      [epoch, elapsedDownMs]
    );
    if (!beat) return null;
    const downMs = Number(beat.down);
    if (downMs > MAX_OUTAGE_MS) {
      await tx.query("UPDATE matches SET outage_abort = true WHERE owner_epoch = $1 AND phase = 'LIVE'", [epoch]);
    }
    return downMs;
  });

/** False when another process has taken over. Gives up early, because this is how an outage is noticed. */
export async function heartbeat(db: Db, epoch: bigint): Promise<boolean> {
  const { rowCount } = await db.query(
    within(
      5_000,
      `UPDATE server_heartbeat SET alive_at = clock_timestamp()
        WHERE epoch = $1 AND (SELECT epoch FROM server_epoch) = $1`,
      [epoch]
    )
  );
  return rowCount === 1;
}

/** Holds the epoch still until the transaction ends, so a new owner can't miss a match created here. */
async function assertOwner(tx: Tx, epoch: bigint): Promise<void> {
  if (!(await one(tx, "SELECT 1 FROM server_epoch WHERE epoch = $1 FOR SHARE", [epoch]))) throw new Refused("SERVER_RESTARTING");
}

// ---------------------------------------------------------------- sessions

const SESSION = "id, handle, avatar, account, active_match_id";
const guestHandle = (): string => `Guest ${randomInt(1_000, 10_000)}`;

export async function createSession(db: Db, tokenHash: Buffer, ipHash: Buffer): Promise<SessionRow> {
  return (await one<SessionRow>(
    db,
    `INSERT INTO sessions (token_hash, handle, ip_hash) VALUES ($1, $2, $3) RETURNING ${SESSION}`,
    [tokenHash, guestHandle(), ipHash]
  ))!;
}

/** A cookie stops working after 30 days without a visit, whether or not the row has been deleted yet. */
export const findSession = (db: Queryable, tokenHash: Buffer): Promise<SessionRow | null> =>
  one(db, `SELECT ${SESSION} FROM sessions WHERE token_hash = $1 AND last_seen_at > now() - interval '30 days'`, [tokenHash]);

/** A client ignores a seek upsert unless its version increased. Keep that change atomic with the profile. */
const bumpOpenSeeks = (tx: Tx, sessionId: string) =>
  tx.query("UPDATE lobby_seeks SET version = version + 1 WHERE creator_session_id = $1 AND status = 'OPEN'", [sessionId]);

export const updateProfile = (db: Db, sessionId: string, handle: string, avatar: AvatarId | null, tokenHash?: Buffer): Promise<SessionRow> =>
  transaction(db, async (tx) => {
    // A wallet login can rotate the cookie between validation and this write.
    const updated = await one<SessionRow>(
      tx,
      `UPDATE sessions SET handle = $2, avatar = $3 WHERE id = $1 AND ($4::bytea IS NULL OR token_hash = $4) RETURNING ${SESSION}`,
      [sessionId, handle, avatar, tokenHash]
    );
    if (!updated) throw new Refused("NOT_FOUND");
    await bumpOpenSeeks(tx, sessionId);
    return updated;
  });

/** Locked rows are skipped: a claim or the end of a game is using them, and the next beat catches up. */
export async function touchSessions(db: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query(
    `UPDATE sessions SET last_seen_at = now()
      WHERE id IN (SELECT id FROM sessions WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED)`,
    [ids]
  );
}

/**
 * Binds a proven account and replaces the token, so a token planted before the login is worthless after it.
 * Returns the tables it closed: staked ones opened with another account, and a casual one if this account
 * already has a table open somewhere else.
 */
export const bindAccount = (db: Db, sessionId: string, account: string, tokenHash: Buffer, allowGeorge = false): Promise<{ id: string; version: number }[]> =>
  transaction(db, async (tx) => {
    const session = await one<SessionRow>(tx, `SELECT ${SESSION} FROM sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (!session) throw new Refused("NOT_FOUND");
    if (session.active_match_id && session.account !== account) throw new Refused("ALREADY_IN_MATCH");
    // Switching wallets must not carry a reserved name over to an unrelated account.
    const handle = validateHandle(session.handle, { allowGeorge }).ok ? session.handle : guestHandle();
    await tx.query("UPDATE sessions SET account = $2, token_hash = $3, handle = $4 WHERE id = $1", [sessionId, account, tokenHash, handle]);
    if (handle !== session.handle) await bumpOpenSeeks(tx, sessionId);
    const close = (kind: "STAKED" | "CASUAL") =>
      all<{ id: string; version: number }>(
        tx,
        `UPDATE lobby_seeks SET status = 'CANCELLED', version = version + 1
          WHERE status = 'OPEN' AND NOT pinned AND creator_session_id = $1 AND creator_account IS DISTINCT FROM $2 AND kind = $3
          RETURNING id, version`,
        [sessionId, account, kind]
      );
    const closed = await close("STAKED");
    // A casual table stays open under the new account. Under the old one, or none, it would escape "one per account".
    await tx.query("SAVEPOINT rename");
    try {
      await tx.query(
        `UPDATE lobby_seeks SET creator_account = $2
          WHERE status = 'OPEN' AND NOT pinned AND creator_session_id = $1 AND creator_account IS DISTINCT FROM $2`,
        [sessionId, account]
      );
      return closed;
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
      await tx.query("ROLLBACK TO SAVEPOINT rename");
      return [...closed, ...(await close("CASUAL"))];
    }
  });

/** Rows of one statement, and statements of one kind in one go. What is left waits for the next hour. */
const FORGET_ROWS = 500;
const FORGET_ROUNDS = 10;
const OLD = "now() - interval '30 days'";
/** Works on the rows that `where` finds, and leaves out any that somebody is using right now. */
const batch = (action: string, table: string, key: string, where: string): string =>
  // An array, because PostgreSQL may run a subquery with a LIMIT more than once.
  `${action} WHERE ${key} = ANY(ARRAY(SELECT ${key} FROM ${table} t WHERE ${where} LIMIT ${FORGET_ROWS} FOR UPDATE SKIP LOCKED))`;

/** What nobody needs any more. The address hashes come first: those are the promise, and the rest is only space. */
const FORGET = {
  "the addresses of old sessions": batch(
    "UPDATE sessions SET ip_hash = ''::bytea",
    "sessions",
    "id",
    `t.last_seen_at < ${OLD} AND t.ip_hash <> ''::bytea`
  ),
  "the addresses of old tables": batch(
    "UPDATE lobby_seeks SET creator_ip_hash = ''::bytea",
    "lobby_seeks",
    "id",
    `t.created_at < ${OLD} AND t.status <> 'OPEN' AND t.creator_ip_hash <> ''::bytea`
  ),
  // Before the sessions, because a table keeps its owner's.
  "tables nobody joined": batch(
    "DELETE FROM lobby_seeks",
    "lobby_seeks",
    "id",
    `t.status IN ('CANCELLED','EXPIRED') AND t.created_at < ${OLD} AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.seek_id = t.id)`
  ),
  // A guest who never chose a name, signed in or sat down anywhere loses nothing by being a new one tomorrow.
  "idle sessions": batch(
    "DELETE FROM sessions",
    "sessions",
    "id",
    `t.last_seen_at < now() - interval '24 hours'
       AND (t.last_seen_at < ${OLD} OR (t.account IS NULL AND t.avatar IS NULL AND t.handle ~ '^Guest [0-9]{4}$'))
       AND NOT EXISTS (SELECT 1 FROM lobby_seeks k WHERE k.creator_session_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM lobby_seeks k WHERE k.joiner_session_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.white_session_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.black_session_id = t.id)
       AND NOT EXISTS (SELECT 1 FROM user_reports r WHERE r.session_id = t.id)`
  ),
  "old calls of the gas account": batch("DELETE FROM relayer_calls", "relayer_calls", "tx_hash", "t.submitted_at < now() - interval '7 days'"),
} as const;

/**
 * Deletes guests who never played after a day, everyone else's idle session after 30 days, and by then the address
 * hashes of all of them, also where a game still points to the row. In small steps, so nobody waits for this. Each kind
 * stands on its own: one that fails is reported at the end and keeps none of the others from being done.
 */
export async function forgetOldSessions(db: Db): Promise<void> {
  const failures: Error[] = [];
  for (const [what, sql] of Object.entries(FORGET)) {
    try {
      for (let round = 0; round < FORGET_ROUNDS; round++) if ((await db.query(sql)).rowCount! < FORGET_ROWS) break;
    } catch (error) {
      failures.push(new Error(`couldn't forget ${what}`, { cause: error }));
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, failures.map((each) => each.message).join(", "));
}

// ---------------------------------------------------------------- lobby

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Fifty random bits as ten Crockford Base32 characters. */
export const newCode = (): string => Array.from(randomBytes(10), (byte) => CROCKFORD[byte & 31]).join("");

const SEEK = `k.id, k.code, k.kind, k.visibility, k.pinned, k.status, k.creator_session_id, k.creator_account, k.creator_side,
  k.base_ms, k.increment_ms, k.stake_lux, k.version, k.expires_at`;

export type NewSeek = Readonly<{
  sessionId: string;
  ipHash: Buffer;
  kind: "CASUAL" | "STAKED";
  visibility: "PUBLIC" | "PRIVATE";
  side: "WHITE" | "BLACK" | "RANDOM";
  baseMs: number;
  incrementMs: number;
  stakeLux: bigint;
}>;

export async function createSeek(db: Db, seek: NewSeek): Promise<SeekWithHandle> {
  for (;;) {
    try {
      return await transaction(db, async (tx) => {
        const session = await one<SessionRow>(tx, `SELECT ${SESSION} FROM sessions WHERE id = $1 FOR UPDATE`, [seek.sessionId]);
        if (!session) throw new Refused("NOT_FOUND");
        if (session.active_match_id) throw new Refused("ALREADY_IN_MATCH");
        if (seek.kind === "STAKED" && !session.account) throw new Refused("WALLET_REQUIRED");
        // An expired table the sweep hasn't reached yet mustn't block a new one.
        await tx.query(
          `UPDATE lobby_seeks SET status = 'EXPIRED', version = version + 1
            WHERE id IN (SELECT id FROM lobby_seeks
                          WHERE status = 'OPEN' AND expires_at <= now() AND (creator_session_id = $1 OR creator_ip_hash = $2)
                          FOR UPDATE SKIP LOCKED)`,
          [seek.sessionId, seek.ipHash]
        );
        const row = await one<SeekRow>(
          tx,
          `INSERT INTO lobby_seeks AS k (code, kind, visibility, creator_session_id, creator_account, creator_ip_hash,
                                         creator_side, base_ms, increment_ms, stake_lux, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + interval '10 minutes')
           RETURNING ${SEEK}`,
          [
            newCode(),
            seek.kind,
            seek.visibility,
            seek.sessionId,
            session.account,
            seek.ipHash,
            seek.side,
            seek.baseMs,
            seek.incrementMs,
            seek.stakeLux,
          ]
        );
        return { ...row!, handle: session.handle, avatar: session.avatar };
      });
    } catch (error) {
      const constraint = uniqueViolation(error);
      if (constraint === "lobby_seeks_code_key") continue;
      if (constraint) throw new Refused("SEEK_LIMIT");
      throw error;
    }
  }
}

export async function cancelPinnedSeeks(db: Db): Promise<void> {
  await db.query("UPDATE lobby_seeks SET status = 'CANCELLED', version = version + 1 WHERE status = 'OPEN' AND pinned");
}

export const openSeeks = (db: Db): Promise<SeekWithHandle[]> =>
  all(
    db,
    `SELECT ${SEEK}, s.handle, s.avatar FROM lobby_seeks k JOIN sessions s ON s.id = k.creator_session_id
      WHERE k.status = 'OPEN' AND k.expires_at > now() ORDER BY k.created_at`
  );

export const seekBy = (db: Db, key: { seekId: string } | { code: string }): Promise<SeekWithHandle | null> =>
  one(
    db,
    `SELECT ${SEEK}, s.handle, s.avatar FROM lobby_seeks k JOIN sessions s ON s.id = k.creator_session_id
      WHERE ${"seekId" in key ? "k.id" : "k.code"} = $1`,
    ["seekId" in key ? key.seekId : key.code]
  );

/** Closes one open table. Null if it wasn't open or isn't this session's. */
export const cancelSeek = (db: Db, seekId: string, sessionId: string): Promise<{ id: string; version: number } | null> =>
  one(
    db,
    `UPDATE lobby_seeks SET status = 'CANCELLED', version = version + 1
      WHERE id = $1 AND creator_session_id = $2 AND status = 'OPEN' RETURNING id, version`,
    [seekId, sessionId]
  );

/** Include a table whose create reply was lost, but never cancel a replacement by session alone. */
export const openSeekForSession = (db: Db, sessionId: string): Promise<{ id: string } | null> =>
  one(db, "SELECT id FROM lobby_seeks WHERE creator_session_id = $1 AND status = 'OPEN' AND NOT pinned", [sessionId]);

/** Closes tables that ran out of time. Skips any row a claim is holding, so it never waits. */
export const expireSeeks = (db: Db): Promise<{ id: string; version: number }[]> =>
  all(
    db,
    `UPDATE lobby_seeks SET status = 'EXPIRED', version = version + 1
      WHERE id IN (SELECT id FROM lobby_seeks WHERE status = 'OPEN' AND expires_at <= now() FOR UPDATE SKIP LOCKED)
      RETURNING id, version`
  );

export type Claim = Readonly<{ seekId: string; joinerId: string; epoch: bigint; publicStakedEnabled: boolean; readyCheckMs?: number }>;
export type Claimed = Readonly<{
  matchId: string;
  seek: SeekRow;
  /** The joiner's own open table, closed because they are in a game now. */
  cancelled: { id: string; version: number }[];
}>;

/** Takes a seat, following §3.2 statement by statement. Throws `Refused` and changes nothing unless it is won. */
export const claimSeat = (db: Db, claim: Claim): Promise<Claimed> =>
  transaction(db, async (tx) => {
    const { seekId, joinerId, epoch } = claim;
    // The creator of a table never changes, so reading it needs no lock.
    const target = await one<{ creator_session_id: string; kind: string; visibility: string }>(
      tx,
      "SELECT creator_session_id, kind, visibility FROM lobby_seeks WHERE id = $1",
      [seekId]
    );
    if (!target) throw new Refused("SEEK_GONE");
    const creatorId = target.creator_session_id;
    if (creatorId === joinerId) throw new Refused("SEEK_GONE");
    await assertOwner(tx, epoch);

    const sessions = await all<SessionRow>(tx, `SELECT ${SESSION} FROM sessions WHERE id IN ($1, $2) ORDER BY id FOR UPDATE`, [joinerId, creatorId]);
    const joiner = sessions.find((s) => s.id === joinerId);
    const creator = sessions.find((s) => s.id === creatorId);
    if (!joiner || !creator) throw new Refused("SEEK_GONE");
    if (joiner.active_match_id) throw new Refused("ALREADY_IN_MATCH");
    if (creator.active_match_id) throw new Refused("SEEK_GONE");
    if (target.kind === "STAKED") {
      if (target.visibility === "PUBLIC" && !claim.publicStakedEnabled) throw new Refused("PUBLIC_STAKED_DISABLED");
      if (!joiner.account) throw new Refused("WALLET_REQUIRED");
    }

    const seek = await one<SeekRow>(
      tx,
      `UPDATE lobby_seeks AS k
          SET status = 'MATCHED', joiner_session_id = $2, matched_at = now(), version = version + 1
        WHERE id = $1 AND status = 'OPEN' AND NOT pinned AND expires_at > now()
          AND creator_session_id <> $2
          AND (kind = 'CASUAL' OR ($3::text IS NOT NULL AND creator_account <> $3))
          AND (kind = 'CASUAL' OR visibility = 'PRIVATE' OR $4)
        RETURNING ${SEEK}`,
      [seekId, joinerId, joiner.account, claim.publicStakedEnabled]
    );
    if (!seek) throw new Refused("SEEK_GONE");

    const cancelled = await all<{ id: string; version: number }>(
      tx,
      `UPDATE lobby_seeks SET status = 'CANCELLED', version = version + 1
        WHERE status = 'OPEN' AND creator_session_id = $1 AND NOT pinned
        RETURNING id, version`,
      [joinerId]
    );

    const creatorIsWhite = seek.creator_side === "RANDOM" ? randomInt(2) === 0 : seek.creator_side === "WHITE";
    const staked = seek.kind === "STAKED";
    const seats = [
      { session: creatorId, account: seek.creator_account },
      { session: joinerId, account: joiner.account },
    ];
    const [white, black] = creatorIsWhite ? [seats[0]!, seats[1]!] : [seats[1]!, seats[0]!];
    const match = await one<{ id: string }>(
      tx,
      `INSERT INTO matches (seek_id, kind, base_ms, increment_ms, start_fen, white_session_id, black_session_id,
                            white_account, black_account, phase, ready_deadline, owner_epoch, white_ms, black_ms, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + $11 * interval '1 ms', $12, $3, $3,
               CASE WHEN $10 = 'LIVE' THEN now() END)
       RETURNING id`,
      [
        seek.id,
        seek.kind,
        seek.base_ms,
        seek.increment_ms,
        STANDARD_FEN,
        white.session,
        black.session,
        // An account on a casual game would be personal data with no use.
        staked ? white.account : null,
        staked ? black.account : null,
        staked ? "READY_CHECK" : "LIVE",
        staked ? (claim.readyCheckMs ?? 60_000) : null,
        epoch,
      ]
    );

    const { rowCount } = await tx.query("UPDATE sessions SET active_match_id = $1 WHERE id IN ($2, $3) AND active_match_id IS NULL", [
      match!.id,
      joinerId,
      creatorId,
    ]);
    if (rowCount !== 2) throw new Refused("SEEK_GONE");
    return { matchId: match!.id, seek, cancelled };
  });

// ---------------------------------------------------------------- matches

const FULL_MATCH = `SELECT m.*, w.handle AS white_handle, b.handle AS black_handle, w.avatar AS white_avatar, b.avatar AS black_avatar,
         k.creator_session_id, k.stake_lux, k.visibility
  FROM matches m
  JOIN sessions w ON w.id = m.white_session_id
  JOIN sessions b ON b.id = m.black_session_id
  JOIN lobby_seeks k ON k.id = m.seek_id`;

export const loadMatch = (db: Queryable, matchId: string): Promise<FullMatch | null> => one(db, `${FULL_MATCH} WHERE m.id = $1`, [matchId]);

export const unfinishedMatches = (db: Db): Promise<FullMatch[]> =>
  all(db, `${FULL_MATCH} WHERE m.phase IN ('READY_CHECK','FUNDING','LIVE') ORDER BY m.created_at`);

/**
 * This process's matches that somebody has to be running. A ready-check counts once its time is up: before that, the
 * answer to the claim may still be on its way here.
 */
export const runnableMatches = (db: Db, epoch: bigint): Promise<Pick<MatchRow, "id" | "kind" | "phase" | "ply" | "outage_abort">[]> =>
  all(
    db,
    `SELECT id, kind, phase, ply, outage_abort FROM matches
      WHERE owner_epoch = $1 AND (phase IN ('FUNDING','LIVE') OR (phase = 'READY_CHECK' AND ready_deadline < clock_timestamp()))
      ORDER BY created_at`,
    [epoch]
  );

/** The longest delay of the spectators' stream. Any game that ended before that is public already. */
const JUST_ENDED = "ended_at > clock_timestamp() - interval '60 seconds'";

/** Games whose end some spectators may not have seen yet. */
export const justEndedMatches = (db: Db): Promise<FullMatch[]> => all(db, `${FULL_MATCH} WHERE m.phase = 'ENDED' AND m.${JUST_ENDED} ORDER BY m.ended_at`);

export const loadMoves = (db: Queryable, matchId: string): Promise<MoveRow[]> =>
  all(
    db,
    "SELECT ply, uci, san, elapsed_ms, clock_ms, client_move_id, received_at FROM match_moves WHERE match_id = $1 ORDER BY ply",
    [matchId]
  );

/**
 * One statement, so a move and its clocks are stored together or not at all. False if this process may not.
 *
 * `received_at` is the time of the insert itself. `now()` is when the statement began, and after waiting for a slow
 * database that would let spectators see the move too early once a restart rebuilds the delay from it.
 */
export async function commitMove(
  db: Db,
  move: Readonly<{ matchId: string; epoch: bigint; clientMoveId: string }> & Omit<PreparedMove, "end" | "fen">
): Promise<boolean> {
  const { rowCount } = await db.query(
    `WITH m AS (
       UPDATE matches
          SET ply = $2, white_ms = $3, black_ms = $4
        WHERE id = $1 AND phase = 'LIVE' AND ply = $2 - 1 AND owner_epoch = $5
       RETURNING id)
     INSERT INTO match_moves (match_id, ply, uci, san, elapsed_ms, clock_ms, client_move_id, received_at)
     SELECT id, $2, $6, $7, $8, $9, $10, clock_timestamp() FROM m
     RETURNING ply`,
    [
      move.matchId,
      move.ply,
      move.clocks.white,
      move.clocks.black,
      move.epoch,
      move.uci,
      move.san,
      move.elapsedMs,
      move.clockMs,
      move.clientMoveId,
    ]
  );
  return rowCount === 1;
}

export const findMove = (db: Queryable, matchId: string, clientMoveId: string): Promise<MoveRow | null> =>
  one(
    db,
    "SELECT ply, uci, san, elapsed_ms, clock_ms, client_move_id, received_at FROM match_moves WHERE match_id = $1 AND client_move_id = $2",
    [matchId, clientMoveId]
  );

/** Sets how many draws a player has offered. The number itself and not "one more", so asking twice changes nothing. */
export async function saveDrawOffers(db: Db, matchId: string, epoch: bigint, color: Color, offers: number): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE matches SET ${color}_draw_offers = $3 WHERE id = $1 AND phase = 'LIVE' AND owner_epoch = $2`,
    [matchId, epoch, offers]
  );
  if (rowCount !== 1) throw new FencedError(`match ${matchId} isn't this process's to change`);
}

/** Always in ID order, the same as a claim, so the two can't deadlock. */
async function releaseSessions(tx: Tx, matchId: string, sessions: readonly string[]): Promise<void> {
  await tx.query("SELECT id FROM sessions WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [sessions]);
  await tx.query("UPDATE sessions SET active_match_id = NULL WHERE active_match_id = $1", [matchId]);
}

export type EndedMatch = Readonly<{
  matchId: string;
  epoch: bigint;
  ply: number;
  end: GameEnd;
  record: Uint8Array;
  gameHash: string;
  /** Null while nobody could compare it with the contract's. `repairJobs` then queues settlement once that is done. */
  outageMarginBlocks: number | null;
}>;

/**
 * Stores the result and everything that follows from it in one transaction: both players are free again, the
 * engine check is queued and, for a staked game, so is settlement. A crash can't leave one without the others.
 *
 * `ended_at` is the moment of the write. `now()` is when the transaction began, and after waiting for a lock that would
 * let spectators see the end too early once a restart rebuilds the delay from it. The row is locked on its own first,
 * because an `UPDATE` works out its values before it waits.
 */
export const endMatch = (db: Db, ended: EndedMatch): Promise<void> =>
  transaction(db, async (tx) => {
    const { matchId, epoch, ply, end } = ended;
    const hash = Buffer.from(ended.gameHash, "hex");
    await tx.query("SELECT 1 FROM matches WHERE id = $1 FOR UPDATE", [matchId]);
    const row = await one<Pick<MatchRow, "kind" | "white_session_id" | "black_session_id">>(
      tx,
      `UPDATE matches SET phase = 'ENDED', ended_at = clock_timestamp(), result = $4, termination = $5, transcript = $6, game_hash = $7
        WHERE id = $1 AND phase = 'LIVE' AND owner_epoch = $2 AND ply = $3
        RETURNING kind, white_session_id, black_session_id`,
      [matchId, epoch, ply, end.result, end.termination, Buffer.from(ended.record), hash]
    );
    if (!row) {
      // The first attempt may have committed before its answer was lost.
      const now = await one<MatchRow>(tx, "SELECT * FROM matches WHERE id = $1", [matchId]);
      if (now?.phase === "ENDED" && now.game_hash?.equals(hash)) return;
      throw new FencedError(`match ${matchId} isn't this process's to end`);
    }
    await releaseSessions(tx, matchId, [row.white_session_id, row.black_session_id]);
    await tx.query("INSERT INTO anticheat_reports (match_id, status, params) VALUES ($1, $2, '{}')", [
      matchId,
      // A void game has no result to protect.
      end.result === 4 ? "INSUFFICIENT_DATA" : "QUEUED",
    ]);
    if (row.kind === "STAKED" && ended.outageMarginBlocks !== null) await insertJob(tx, matchId, ended.outageMarginBlocks);
  });

const insertJob = (tx: Queryable, matchId: string, margin: number) =>
  tx.query(
    `INSERT INTO settlement_jobs (match_id, game_hash, review_cutoff)
     SELECT m.id, m.game_hash, b.settlement_deadline - $2
       FROM matches m JOIN escrow_bindings b ON b.match_id = m.id
      WHERE m.id = $1 AND m.phase = 'ENDED' AND b.state = 'FUNDED'
     ON CONFLICT DO NOTHING`,
    [matchId, margin]
  );

/** Creates the job of any finished staked game that has none, for example after a restore or a start without a node. */
export async function repairJobs(db: Db, margin: number): Promise<void> {
  const missing = await all<{ id: string }>(
    db,
    `SELECT m.id FROM matches m JOIN escrow_bindings b ON b.match_id = m.id
      WHERE m.phase = 'ENDED' AND b.state = 'FUNDED' AND NOT EXISTS (SELECT 1 FROM settlement_jobs j WHERE j.match_id = m.id)`
  );
  for (const { id } of missing) await insertJob(db, id, margin);
}

/** What happens to the table when its match never started. */
export type SeekAfterAbort = "REOPEN" | "CLOSE" | "KEEP";

/**
 * Gives up on a match that isn't live yet. Returns the table if it is open again, or null. False means the
 * match had already moved on.
 */
export const abortMatch = (db: Db, matchId: string, epoch: bigint, seek: SeekAfterAbort): Promise<SeekWithHandle | null | false> =>
  transaction(db, async (tx) => {
    const row = await one<Pick<MatchRow, "seek_id" | "white_session_id" | "black_session_id">>(
      tx,
      `UPDATE matches SET phase = 'ABORTED', ended_at = now()
        WHERE id = $1 AND phase IN ('READY_CHECK','FUNDING') AND owner_epoch = $2
        RETURNING seek_id, white_session_id, black_session_id`,
      [matchId, epoch]
    );
    if (!row) return false;
    await releaseSessions(tx, matchId, [row.white_session_id, row.black_session_id]);
    await tx.query("UPDATE escrow_bindings SET state = 'ABANDONED', updated_at = now() WHERE match_id = $1 AND state <> 'FUNDED'", [matchId]);
    if (seek === "KEEP") return null;
    if (seek === "REOPEN") {
      await tx.query("SAVEPOINT reopen");
      try {
        const open = await one<SeekWithHandle>(
          tx,
          `UPDATE lobby_seeks AS k SET status = 'OPEN', joiner_session_id = NULL, matched_at = NULL, version = version + 1
             FROM sessions s
            WHERE k.id = $1 AND k.status = 'MATCHED' AND k.expires_at > now() AND s.id = k.creator_session_id
            RETURNING ${SEEK}, s.handle, s.avatar`,
          [row.seek_id]
        );
        if (open) return open;
      } catch (error) {
        // Someone at the same address opened a table in the meantime.
        if (!uniqueViolation(error)) throw error;
        await tx.query("ROLLBACK TO SAVEPOINT reopen");
      }
    }
    await tx.query(
      "UPDATE lobby_seeks SET status = 'CANCELLED', joiner_session_id = NULL, matched_at = NULL, version = version + 1 WHERE id = $1 AND status = 'MATCHED'",
      [row.seek_id]
    );
    return null;
  });

// ---------------------------------------------------------------- funding

export const setReady = (db: Db, matchId: string, epoch: bigint, color: Color): Promise<{ white_ready: boolean; black_ready: boolean } | null> =>
  one(
    db,
    `UPDATE matches SET ${color}_ready = true
      WHERE id = $1 AND phase = 'READY_CHECK' AND owner_epoch = $2 AND ready_deadline > now()
      RETURNING white_ready, black_ready`,
    [matchId, epoch]
  );

export type NewBinding = Readonly<{
  matchId: string;
  epoch: bigint;
  contractId: string;
  escrowMatchId: string;
  salt: string;
  creatorAccount: string;
  opponentAccount: string;
  creatorSide: "White" | "Black";
  stakeLux: bigint;
}>;

export const startFunding = (db: Db, b: NewBinding): Promise<boolean> =>
  transaction(db, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE matches AS m SET phase = 'FUNDING'
         FROM lobby_seeks AS k
        WHERE m.id = $1 AND m.phase = 'READY_CHECK' AND m.owner_epoch = $2
          AND k.id = m.seek_id AND (k.visibility = 'PRIVATE' OR (m.white_ready AND m.black_ready))`,
      [b.matchId, b.epoch]
    );
    if (rowCount !== 1) return false;
    await tx.query(
      `INSERT INTO escrow_bindings (match_id, contract_id, escrow_match_id, salt, creator_account, opponent_account, creator_side, stake_lux)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        b.matchId,
        Buffer.from(b.contractId, "hex"),
        Buffer.from(b.escrowMatchId, "hex"),
        Buffer.from(b.salt, "hex"),
        b.creatorAccount,
        b.opponentAccount,
        b.creatorSide,
        b.stakeLux,
      ]
    );
    return true;
  });

export const loadBinding = (db: Queryable, matchId: string): Promise<BindingRow | null> =>
  one(db, "SELECT * FROM escrow_bindings WHERE match_id = $1", [matchId]);

/** A node can lag even after a deposit was observed. Never move the reclaim cursor for this bookkeeping. */
export async function markSeenOnChain(db: Db, binding: BindingRow): Promise<void> {
  if (binding.seen_on_chain_at !== null) return;
  const { rows } = await db.query<{ seen_on_chain_at: Date }>(
    `UPDATE escrow_bindings SET seen_on_chain_at = COALESCE(seen_on_chain_at, now())
      WHERE match_id = $1 RETURNING seen_on_chain_at`,
    [binding.match_id]
  );
  binding.seen_on_chain_at = rows[0]!.seen_on_chain_at;
}

/** What funding still in progress may add to the escrow, in LUX. Counts a full pot until the create is final. */
export async function promisedLux(db: Db): Promise<bigint> {
  const row = await one<{ sum: string }>(
    db,
    `SELECT COALESCE(SUM(stake_lux * CASE state WHEN 'AWAITING_CREATE' THEN 2 ELSE 1 END), 0)::text AS sum
       FROM escrow_bindings WHERE state IN ('AWAITING_CREATE','AWAITING_JOIN')`
  );
  return BigInt(row!.sum);
}

/** False if this process no longer owns the match, or if the binding has moved on already. */
export async function markCreated(db: Db, matchId: string, epoch: bigint, createTx: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `WITH m AS (SELECT id FROM matches WHERE id = $1 AND phase = 'FUNDING' AND owner_epoch = $3 FOR SHARE)
     UPDATE escrow_bindings b SET state = 'AWAITING_JOIN', create_tx = $2, updated_at = now()
       FROM m WHERE b.match_id = m.id AND b.state = 'AWAITING_CREATE'`,
    [matchId, Buffer.from(createTx, "hex"), epoch]
  );
  return rowCount === 1;
}

/** Only called with a `funded` verdict. The binding and the match change together. */
export const markFunded = (
  db: Db,
  funded: Readonly<{ matchId: string; epoch: bigint; joinTx: string; height: number; settlementDeadline: bigint }>
): Promise<boolean> =>
  transaction(db, async (tx) => {
    const match = await tx.query(
      "UPDATE matches SET phase = 'LIVE', started_at = now() WHERE id = $1 AND phase = 'FUNDING' AND owner_epoch = $2",
      [funded.matchId, funded.epoch]
    );
    if (match.rowCount !== 1) return false;
    const binding = await tx.query(
      `UPDATE escrow_bindings SET state = 'FUNDED', join_tx = $2, funded_height = $3, settlement_deadline = $4, updated_at = now()
        WHERE match_id = $1 AND state = 'AWAITING_JOIN'`,
      [funded.matchId, Buffer.from(funded.joinTx, "hex"), funded.height, funded.settlementDeadline]
    );
    if (binding.rowCount !== 1) throw new Error("the binding wasn't waiting for a join");
    return true;
  });

/** Matches nobody will play on the active contract, paged stably so sub-minimum or stuck rows cannot starve later ones. */
export const abandonedBindings = (
  db: Db,
  contractId: string,
  after: Readonly<{ updatedAtCursor: string; matchId: string }> | null = null,
  limit = 50
): Promise<(BindingRow & { updated_at_cursor: string })[]> =>
  all(
    db,
    `SELECT *, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_cursor
       FROM escrow_bindings
      WHERE state = 'ABANDONED' AND returned_at IS NULL AND contract_id = $1
        AND ($2::timestamptz IS NULL OR (updated_at, match_id) > ($2, $3::uuid))
      ORDER BY updated_at, match_id
      LIMIT $4`,
    [Buffer.from(contractId, "hex"), after?.updatedAtCursor ?? null, after?.matchId ?? null, limit]
  );

/** Recheck a missing deposit under the row lock in case another poll has since observed it. */
export const markReturned = (db: Db, matchId: string, reason: "claimed" | "never-deposited"): Promise<boolean> =>
  transaction(db, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE escrow_bindings SET returned_at = now()
        WHERE match_id = $1 AND state = 'ABANDONED' AND returned_at IS NULL
          AND ($2 OR (create_tx IS NULL AND seen_on_chain_at IS NULL))`,
      [matchId, reason === "claimed"]
    );
    if (!rowCount) return false;
    await forgetSubmissions(tx, matchId);
    return true;
  });

// ---------------------------------------------------------------- anti-cheat

/** The next game to analyse, staked ones first. A job whose worker died comes back once its lease runs out. */
export const leaseReport = (db: Db, leaseMs: number): Promise<(ReportRow & { kind: "CASUAL" | "STAKED" }) | null> =>
  one(
    db,
    `UPDATE anticheat_reports r
        SET status = 'RUNNING', attempts = r.attempts + 1, lease_until = now() + $1 * interval '1 ms'
       FROM matches m
      WHERE m.id = r.match_id AND r.match_id = (
              SELECT q.match_id FROM anticheat_reports q JOIN matches n ON n.id = q.match_id
               WHERE q.status = 'QUEUED' OR (q.status = 'RUNNING' AND q.lease_until < now())
               ORDER BY (n.kind = 'STAKED') DESC, q.created_at
                 FOR UPDATE OF q SKIP LOCKED LIMIT 1)
      RETURNING r.match_id, r.status, r.user_reports, r.decision, r.attempts, m.kind`,
    [leaseMs]
  );

export type StoredReport = Readonly<{
  matchId: string;
  attempt: number;
  status: "QUEUED" | "CLEAR" | "INSUFFICIENT_DATA" | "FLAGGED" | "FAILED";
  engineSha256?: string | null;
  params?: unknown;
  white?: unknown;
  black?: unknown;
}>;

/** Ignored if another attempt has started since, or if settlement stopped waiting. */
export async function storeReport(db: Db, r: StoredReport): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE anticheat_reports
        SET status = $3, engine_sha256 = $4, params = COALESCE($5::jsonb, params), white = $6, black = $7, lease_until = NULL
      WHERE match_id = $1 AND status = 'RUNNING' AND attempts = $2`,
    [
      r.matchId,
      r.attempt,
      r.status,
      r.engineSha256 ? Buffer.from(r.engineSha256, "hex") : null,
      r.params ? JSON.stringify(r.params) : null,
      r.white ? JSON.stringify(r.white) : null,
      r.black ? JSON.stringify(r.black) : null,
    ]
  );
  return rowCount === 1;
}

/** Gives back a report lease interrupted by shutdown without consuming a retry attempt. */
export async function releaseReport(db: Db, matchId: string, attempt: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE anticheat_reports
        SET status = 'QUEUED', attempts = GREATEST(0, attempts - 1), lease_until = NULL
      WHERE match_id = $1 AND status = 'RUNNING' AND attempts = $2`,
    [matchId, attempt]
  );
  return rowCount === 1;
}

/** Counts one report per player per game. It changes a number the reviewer sees and nothing else. */
export const addUserReport = (db: Db, matchId: string, sessionId: string): Promise<boolean> =>
  transaction(db, async (tx) => {
    const { rowCount } = await tx.query("INSERT INTO user_reports (match_id, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [matchId, sessionId]);
    if (rowCount !== 1) return false;
    await tx.query("UPDATE anticheat_reports SET user_reports = user_reports + 1 WHERE match_id = $1", [matchId]);
    return true;
  });

/**
 * A person's verdict on a flagged game. False unless the engine flagged it, nobody decided yet and settlement is
 * still waiting for the answer. With `currentHeight`, it is also false from the review cutoff on: by then the game is
 * void, even if the worker hasn't got round to saying so. Locks the job first and then the report, in the same order as
 * `decideJob`.
 */
export const reviewReport = (
  db: Db,
  matchId: string,
  decision: "MANUAL_CLEAR" | "MANUAL_VOID",
  note: string,
  currentHeight?: bigint
): Promise<boolean> =>
  transaction(db, async (tx) => {
    const beforeCutoff = currentHeight === undefined ? "" : "AND $2 < review_cutoff";
    const waiting = await one(
      tx,
      `SELECT 1 FROM settlement_jobs
        WHERE match_id = $1 AND step IN ('SIGN_VERIFY','SUBMIT_VERIFY','HOLD') AND outcome IS NULL ${beforeCutoff} FOR UPDATE`,
      currentHeight === undefined ? [matchId] : [matchId, currentHeight]
    );
    if (!waiting) return false;
    const { rowCount } = await tx.query(
      `UPDATE anticheat_reports SET decision = $2, review_note = $3, decided_at = now()
        WHERE match_id = $1 AND status = 'FLAGGED' AND decision IS NULL`,
      [matchId, decision, note]
    );
    return rowCount === 1;
  });

// ---------------------------------------------------------------- settlement

export const loadJob = (db: Queryable, matchId: string): Promise<JobRow | null> =>
  one(db, "SELECT * FROM settlement_jobs WHERE match_id = $1", [matchId]);

/** Takes the next job that is due. Nobody else gets it until the lease runs out. */
export const leaseJob = (db: Db, leaseMs: number): Promise<JobRow | null> =>
  one(
    db,
    // Whole milliseconds, because the lease comes back as a JavaScript date and has to compare equal.
    `UPDATE settlement_jobs SET lease_until = date_trunc('milliseconds', now() + $1 * interval '1 ms'), updated_at = now()
      WHERE match_id = (SELECT match_id FROM settlement_jobs
                         WHERE step NOT IN ('DONE','EXPIRED') AND next_attempt_at <= now()
                           AND (lease_until IS NULL OR lease_until < now())
                         ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`,
    [leaseMs]
  );

/** Gives back a settlement lease interrupted by shutdown so the replacement process picks it up immediately. */
export async function releaseJob(db: Queryable, job: JobRow): Promise<boolean> {
  const { rowCount } = await db.query(
    "UPDATE settlement_jobs SET lease_until = NULL, updated_at = now() WHERE match_id = $1 AND lease_until = $2",
    [job.match_id, job.lease_until]
  );
  return rowCount === 1;
}

export type JobChange = Readonly<{
  step?: JobStep;
  outcome?: 1 | 2 | 3 | 4;
  verifySig?: string;
  settleSig?: string;
  verifyTx?: string;
  settleTx?: string;
  holdMs?: number;
  /** Set when the step failed. Cleared by the next step that works. */
  error?: string;
  waitMs: number;
}>;

/** Saves progress and gives the lease back. A worker whose lease was taken over changes nothing. */
export async function saveJob(db: Queryable, job: JobRow, change: JobChange): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE settlement_jobs
        SET step = COALESCE($3, step),
            outcome = COALESCE(outcome, $4),
            verify_sig = COALESCE(verify_sig, $5),
            settle_sig = COALESCE(settle_sig, $6),
            verify_tx = COALESCE($7, verify_tx),
            settle_tx = COALESCE($8, settle_tx),
            hold_until = COALESCE(hold_until, now() + $9 * interval '1 ms'),
            attempts = CASE WHEN $10::text IS NULL THEN 0 ELSE attempts + 1 END,
            last_error = $10,
            next_attempt_at = now() + $11 * interval '1 ms',
            lease_until = NULL,
            updated_at = now()
      WHERE match_id = $1 AND lease_until = $2`,
    [
      job.match_id,
      job.lease_until,
      change.step ?? null,
      change.outcome ?? null,
      change.verifySig ?? null,
      change.settleSig ?? null,
      change.verifyTx ? Buffer.from(change.verifyTx, "hex") : null,
      change.settleTx ? Buffer.from(change.settleTx, "hex") : null,
      change.holdMs ?? null,
      change.error ?? null,
      change.waitMs,
    ]
  );
  return rowCount === 1;
}

/** The last step of a job. What the gas account sent for it isn't needed any more. */
export const finishJob = (db: Db, job: JobRow, step: "DONE" | "EXPIRED"): Promise<boolean> =>
  transaction(db, async (tx) => {
    const saved = await saveJob(tx, job, { step, waitMs: 0 });
    if (saved) await forgetSubmissions(tx, job.match_id);
    return saved;
  });

export type Submission = Readonly<{
  key: string;
  matchId: string;
  fn: string;
  txHash: string;
  nonce: bigint | null;
  /** How many transactions for this call are known to have failed in a block. */
  failures: number;
}>;
/** `ageMs` is by the database's own clock, so a restart doesn't matter to it. */
export type StoredSubmission = Submission & Readonly<{ ageMs: number }>;

/** The latest transaction for a call takes the place of the one before. Each one counts once towards the daily limits. */
export const saveSubmission = async (db: Db, s: Submission): Promise<void> =>
  void (await db.query(
    `WITH paid AS (INSERT INTO relayer_calls (tx_hash, match_id) VALUES ($4, $2) ON CONFLICT DO NOTHING)
     INSERT INTO relayer_submissions AS r (op_key, match_id, fn, tx_hash, nonce, failures) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (op_key) DO UPDATE SET tx_hash = EXCLUDED.tx_hash, nonce = EXCLUDED.nonce, failures = EXCLUDED.failures,
       submitted_at = CASE WHEN r.tx_hash = EXCLUDED.tx_hash THEN r.submitted_at ELSE clock_timestamp() END`,
    [s.key, s.matchId, s.fn, Buffer.from(s.txHash, "hex"), s.nonce, s.failures]
  ));

const LAST_DAY = "submitted_at > clock_timestamp() - interval '24 hours'";

/** How many transactions the gas account sent in the last 24 hours. */
export const relayedCalls = async (db: Db): Promise<number> =>
  (await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM relayer_calls WHERE ${LAST_DAY}`))!.n;

/** For how many other matches it did that, counted for whichever of this match's two players had more of them. */
export const relayedMatches = async (db: Db, b: Pick<BindingRow, "match_id" | "creator_account" | "opponent_account">): Promise<number> =>
  (await one<{ n: number }>(
    db,
    `SELECT COALESCE(MAX(played.n), 0)::int AS n FROM (
       SELECT count(DISTINCT c.match_id) AS n
         FROM relayer_calls c JOIN escrow_bindings b ON b.match_id = c.match_id
         JOIN unnest(ARRAY[$2, $3]) AS player(account) ON player.account IN (b.creator_account, b.opponent_account)
        WHERE c.${LAST_DAY} AND c.match_id <> $1
        GROUP BY player.account) AS played`,
    [b.match_id, b.creator_account, b.opponent_account]
  ))!.n;

/** What was sent for one match, or for all of them. */
export async function loadSubmissions(db: Db, matchId: string | null = null): Promise<StoredSubmission[]> {
  const rows = await all<{ op_key: string; match_id: string; fn: string; tx_hash: Buffer; nonce: string | null; failures: number; age: string }>(
    db,
    `SELECT op_key, match_id, fn, tx_hash, nonce, failures, GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - submitted_at) * 1000)::bigint AS age
       FROM relayer_submissions WHERE $1::uuid IS NULL OR match_id = $1`,
    [matchId]
  );
  return rows.map((r) => ({
    key: r.op_key,
    matchId: r.match_id,
    fn: r.fn,
    txHash: r.tx_hash.toString("hex"),
    nonce: r.nonce === null ? null : BigInt(r.nonce),
    failures: r.failures,
    ageMs: Number(r.age),
  }));
}

const forgetSubmissions = (tx: Tx, matchId: string) => tx.query("DELETE FROM relayer_submissions WHERE match_id = $1", [matchId]);

export type Verdict = Readonly<{
  outcome: 1 | 2 | 3 | 4;
  /** Stored with the report, unless a person's decision is there already. */
  decision?: "AUTO_CLEAR" | "TIMEOUT_VOID";
  /** The check never finished, and now it can't any more. */
  failed?: boolean;
}>;

/**
 * Stores why the game settles the way it does, and the outcome, in one step.
 *
 * `judge` gets the report as it is while both rows are locked, so a flag or a review that arrives at the last moment
 * is either seen here or comes too late to be stored. Its answer is "WAIT" if there is nothing to decide yet. False
 * means that the lease ran out: another worker has the job, and nothing was changed.
 */
export const decideJob = (db: Db, job: JobRow, judge: (report: ReportRow | null) => Verdict | "WAIT"): Promise<Verdict | "WAIT" | false> =>
  transaction(db, async (tx) => {
    const mine = await one(
      tx,
      "SELECT 1 FROM settlement_jobs WHERE match_id = $1 AND lease_until = $2 AND step = 'HOLD' AND outcome IS NULL FOR UPDATE",
      [job.match_id, job.lease_until]
    );
    if (!mine) return false;
    const verdict = judge(
      await one<ReportRow>(tx, "SELECT match_id, status, user_reports, decision, attempts FROM anticheat_reports WHERE match_id = $1 FOR UPDATE", [job.match_id])
    );
    if (verdict === "WAIT") return verdict;
    // Both rows are locked, so none of these can miss unless `judge` is wrong. Then nothing at all is stored.
    const must = async (what: string, sql: string, params: unknown[]): Promise<void> => {
      if ((await tx.query(sql, params)).rowCount !== 1) throw new Error(`match ${job.match_id}: ${what}`);
    };
    if (verdict.failed) {
      await must(
        "the engine check had finished after all",
        "UPDATE anticheat_reports SET status = 'FAILED', lease_until = NULL WHERE match_id = $1 AND status IN ('QUEUED','RUNNING')",
        [job.match_id]
      );
    }
    if (verdict.decision) {
      await must(
        `the report doesn't allow ${verdict.decision}`,
        `UPDATE anticheat_reports SET decision = $2, decided_at = now()
          WHERE match_id = $1 AND decision IS NULL AND ${verdict.decision === "AUTO_CLEAR" ? "status <> 'FLAGGED'" : "status = 'FLAGGED'"}`,
        [job.match_id, verdict.decision]
      );
    }
    if (!(await saveJob(tx, job, { step: "SIGN_SETTLE", outcome: verdict.outcome, waitMs: 0 }))) {
      throw new Error(`match ${job.match_id}: the lease was lost while deciding`);
    }
    return verdict;
  });

/** How many signatures this database knows for a contract. The signer's journal must have at least as many. */
export async function countSignatures(db: Db, contractId: string): Promise<number> {
  const row = await one<{ n: string }>(
    db,
    `SELECT (COUNT(j.verify_sig) + COUNT(j.settle_sig))::text AS n
       FROM settlement_jobs j JOIN escrow_bindings b ON b.match_id = j.match_id WHERE b.contract_id = $1`,
    [Buffer.from(contractId, "hex")]
  );
  return Number(row!.n);
}

// ---------------------------------------------------------------- who to hold a missed ready-check against

export const identityOf = (db: Queryable, sessionId: string): Promise<{ id: string; account: string | null; ip_hash: Buffer } | null> =>
  one(db, "SELECT id, account, ip_hash FROM sessions WHERE id = $1", [sessionId]);

/** The address a session last connected from. */
export async function seenFrom(db: Queryable, sessionId: string, ipHash: Buffer): Promise<void> {
  await db.query("UPDATE sessions SET ip_hash = $2, last_seen_at = now() WHERE id = $1", [sessionId, ipHash]);
}
