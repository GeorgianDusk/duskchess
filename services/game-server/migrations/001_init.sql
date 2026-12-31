-- The schema in docs/phase1-architecture.md §3.1, unchanged.

CREATE TABLE sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  handle          text  NOT NULL,                       -- server-generated, e.g. "Guest 4821"
  account         text,                                 -- set only after a verified signAuth
  ip_hash         bytea NOT NULL,                       -- HMAC of IPv4, or of the IPv6 /64
  active_match_id uuid,                                 -- at most one live match per session
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lobby_seeks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code               text NOT NULL UNIQUE CHECK (code ~ '^[0-9A-HJKMNP-TV-Z]{10}$'),
  kind               text NOT NULL CHECK (kind IN ('CASUAL','STAKED')),
  visibility         text NOT NULL CHECK (visibility IN ('PUBLIC','PRIVATE')),
  pinned             boolean NOT NULL DEFAULT false,    -- the "Challenge George" seat only
  status             text NOT NULL DEFAULT 'OPEN'
                     CHECK (status IN ('OPEN','MATCHED','CANCELLED','EXPIRED')),
  creator_session_id uuid NOT NULL REFERENCES sessions(id),
  creator_account    text,
  creator_ip_hash    bytea NOT NULL,
  creator_side       text NOT NULL CHECK (creator_side IN ('WHITE','BLACK','RANDOM')),
  base_ms            integer NOT NULL,
  increment_ms       integer NOT NULL,
  stake_lux          bigint  NOT NULL DEFAULT 0,
  joiner_session_id  uuid REFERENCES sessions(id),
  version            integer NOT NULL DEFAULT 1,        -- rises on every change
  created_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,              -- created_at + 10 min
  matched_at         timestamptz,
  CHECK ((base_ms, increment_ms) IN ((60000,0),(120000,1000),(180000,0),(300000,0),(600000,0))),
  CHECK ((kind = 'CASUAL' AND stake_lux = 0)
      OR (kind = 'STAKED' AND stake_lux BETWEEN 1 AND 2000000000 AND creator_account IS NOT NULL)),
  CHECK ((status = 'MATCHED') = (joiner_session_id IS NOT NULL))
);
CREATE UNIQUE INDEX seek_one_open_per_session ON lobby_seeks (creator_session_id)
  WHERE status = 'OPEN' AND NOT pinned;
CREATE UNIQUE INDEX seek_one_open_per_ip ON lobby_seeks (creator_ip_hash)
  WHERE status = 'OPEN' AND NOT pinned;
CREATE UNIQUE INDEX seek_one_open_per_account ON lobby_seeks (creator_account)
  WHERE status = 'OPEN' AND NOT pinned AND creator_account IS NOT NULL;
CREATE UNIQUE INDEX seek_one_pinned ON lobby_seeks (pinned) WHERE status = 'OPEN' AND pinned;
CREATE INDEX seek_board ON lobby_seeks (created_at) WHERE status = 'OPEN' AND visibility = 'PUBLIC';

CREATE TABLE matches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seek_id          uuid NOT NULL REFERENCES lobby_seeks(id),
  kind             text NOT NULL CHECK (kind IN ('CASUAL','STAKED')),
  base_ms          integer NOT NULL,
  increment_ms     integer NOT NULL,
  start_fen        text NOT NULL,
  white_session_id uuid NOT NULL REFERENCES sessions(id),
  black_session_id uuid NOT NULL REFERENCES sessions(id),
  white_account    text,
  black_account    text,
  phase            text NOT NULL CHECK (phase IN ('READY_CHECK','FUNDING','LIVE','ENDED','ABORTED')),
  ready_deadline   timestamptz,
  white_ready      boolean NOT NULL DEFAULT false,
  black_ready      boolean NOT NULL DEFAULT false,
  owner_epoch      bigint  NOT NULL,                    -- the process allowed to write
  ply              integer NOT NULL DEFAULT 0 CHECK (ply BETWEEN 0 AND 600),
  white_ms         integer NOT NULL,                    -- left after the last committed ply
  black_ms         integer NOT NULL,
  started_at       timestamptz,
  ended_at         timestamptz,
  result           smallint CHECK (result BETWEEN 1 AND 4),
  termination      smallint CHECK (termination BETWEEN 1 AND 13),
  transcript       bytea,                               -- the exact section 4 bytes
  game_hash        bytea CHECK (octet_length(game_hash) = 32),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (white_session_id <> black_session_id),
  CHECK (kind = 'CASUAL' OR (white_account IS NOT NULL AND black_account IS NOT NULL
                             AND white_account <> black_account)),
  CHECK (phase <> 'ENDED' OR (ended_at IS NOT NULL AND result IS NOT NULL
         AND termination IS NOT NULL AND transcript IS NOT NULL
         AND game_hash IS NOT NULL AND game_hash = sha256(transcript)))
);
CREATE UNIQUE INDEX match_one_per_seek ON matches (seek_id) WHERE phase <> 'ABORTED';
ALTER TABLE sessions ADD FOREIGN KEY (active_match_id) REFERENCES matches(id);

CREATE TABLE match_moves (
  match_id       uuid     NOT NULL REFERENCES matches(id),
  ply            smallint NOT NULL CHECK (ply BETWEEN 1 AND 600),
  uci            text     NOT NULL CHECK (uci ~ '^[a-h][1-8][a-h][1-8][qrbn]?$'),
  san            text     NOT NULL,
  elapsed_ms     integer  NOT NULL CHECK (elapsed_ms >= 0),
  clock_ms       integer  NOT NULL CHECK (clock_ms >= 0),  -- mover's clock after the move
  client_move_id uuid     NOT NULL,                        -- makes a resend harmless
  received_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, ply),
  UNIQUE (match_id, client_move_id)
);

CREATE TABLE anticheat_reports (
  match_id        uuid PRIMARY KEY REFERENCES matches(id),
  status          text NOT NULL DEFAULT 'QUEUED'
                  CHECK (status IN ('QUEUED','RUNNING','CLEAR','INSUFFICIENT_DATA','FLAGGED','FAILED')),
  engine_sha256   bytea CHECK (octet_length(engine_sha256) = 32),
  params          jsonb NOT NULL,
  white           jsonb,
  black           jsonb,
  user_reports    integer NOT NULL DEFAULT 0,             -- shown to the reviewer, decides nothing
  decision        text CHECK (decision IN ('AUTO_CLEAR','MANUAL_CLEAR','MANUAL_VOID','TIMEOUT_VOID')),
  review_note     text,
  attempts        integer NOT NULL DEFAULT 0,
  lease_until     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  CHECK (decision NOT IN ('MANUAL_VOID','TIMEOUT_VOID') OR status = 'FLAGGED')
);

CREATE TABLE escrow_bindings (
  match_id            uuid PRIMARY KEY REFERENCES matches(id),
  contract_id         bytea NOT NULL CHECK (octet_length(contract_id) = 32),
  escrow_match_id     bytea NOT NULL CHECK (octet_length(escrow_match_id) = 32),
  salt                bytea NOT NULL CHECK (octet_length(salt) = 32),
  creator_account     text  NOT NULL,
  opponent_account    text  NOT NULL,
  creator_side        text  NOT NULL CHECK (creator_side IN ('White','Black')),
  stake_lux           bigint NOT NULL CHECK (stake_lux BETWEEN 1 AND 2000000000),
  create_tx           bytea UNIQUE CHECK (octet_length(create_tx) = 32),
  join_tx             bytea UNIQUE CHECK (octet_length(join_tx) = 32),
  state               text NOT NULL DEFAULT 'AWAITING_CREATE'
                      CHECK (state IN ('AWAITING_CREATE','AWAITING_JOIN','FUNDED','ABANDONED')),
  funded_height       bigint,
  settlement_deadline bigint,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, escrow_match_id),
  CHECK (state <> 'FUNDED' OR (create_tx IS NOT NULL AND join_tx IS NOT NULL
         AND funded_height IS NOT NULL AND settlement_deadline IS NOT NULL
         AND settlement_deadline > funded_height))
);

CREATE TABLE settlement_jobs (
  match_id        uuid PRIMARY KEY REFERENCES escrow_bindings(match_id),
  step            text NOT NULL DEFAULT 'SIGN_VERIFY'
                  CHECK (step IN ('SIGN_VERIFY','SUBMIT_VERIFY','HOLD','SIGN_SETTLE',
                                  'SUBMIT_SETTLE','PAYOUT','DONE','EXPIRED')),
  game_hash       bytea NOT NULL CHECK (octet_length(game_hash) = 32),
  outcome         smallint CHECK (outcome BETWEEN 1 AND 4),   -- the board result, or 4 (Void)
  verify_sig      text,
  settle_sig      text,
  verify_tx       bytea,
  settle_tx       bytea,
  hold_until      timestamptz,
  review_cutoff   bigint NOT NULL,                             -- block height
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until     timestamptz,
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (step NOT IN ('SUBMIT_SETTLE','PAYOUT','DONE')
         OR (outcome IS NOT NULL AND settle_sig IS NOT NULL))
);
CREATE INDEX settlement_due ON settlement_jobs (next_attempt_at) WHERE step NOT IN ('DONE','EXPIRED');

CREATE TABLE server_epoch (one boolean PRIMARY KEY DEFAULT true CHECK (one), epoch bigint NOT NULL);
INSERT INTO server_epoch (epoch) VALUES (0);
