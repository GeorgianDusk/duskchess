-- Two facts §3.1 has no column for.

-- When the owning server was last alive. Without it a restart can't tell a 5 s outage from one over 120 s, which
-- voids live games (§2.3). A table of its own, so a heartbeat never waits for a claim that holds server_epoch.
CREATE TABLE server_heartbeat (
  one      boolean PRIMARY KEY DEFAULT true CHECK (one),
  epoch    bigint NOT NULL,
  alive_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO server_heartbeat (epoch) VALUES (0);

-- Who reported which game, so each player counts once. anticheat_reports only holds the total.
CREATE TABLE user_reports (
  match_id   uuid NOT NULL REFERENCES matches(id),
  session_id uuid NOT NULL REFERENCES sessions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, session_id)
);
