-- For the hourly clean-up. Deleting a session or a table makes PostgreSQL look for every row that points to it.
CREATE INDEX idx_lobby_seeks_creator_session ON lobby_seeks (creator_session_id);
CREATE INDEX idx_lobby_seeks_joiner_session ON lobby_seeks (joiner_session_id) WHERE joiner_session_id IS NOT NULL;
CREATE INDEX idx_lobby_seeks_open_expires ON lobby_seeks (expires_at) WHERE status = 'OPEN';
CREATE INDEX idx_matches_white_session ON matches (white_session_id);
CREATE INDEX idx_matches_black_session ON matches (black_session_id);
-- match_one_per_seek leaves out aborted matches, and those point to their table as well.
CREATE INDEX idx_matches_seek ON matches (seek_id);
CREATE INDEX idx_user_reports_session ON user_reports (session_id);
CREATE INDEX idx_sessions_last_seen ON sessions (last_seen_at);

-- Every transaction the gas account paid for. relayer_submissions forgets a match once it is over, and its daily limits
-- have to outlive both that and a restart.
CREATE TABLE relayer_calls (
  tx_hash      bytea PRIMARY KEY CHECK (octet_length(tx_hash) = 32),
  match_id     uuid NOT NULL REFERENCES matches(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX idx_relayer_calls_submitted ON relayer_calls (submitted_at);

-- How often this call reached a block and failed there. Each time costs gas, so it isn't tried for ever.
ALTER TABLE relayer_submissions ADD COLUMN failures smallint NOT NULL DEFAULT 0;
