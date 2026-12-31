-- What the gas account sent and hasn't seen in effect for good. In memory alone, a restart would pay for the same call twice
-- or take a nonce that a waiting transaction already has. Rows go when the match needs no more calls.
CREATE TABLE relayer_submissions (
  op_key       text PRIMARY KEY,                       -- match, function and, for claim_for, the player
  match_id     uuid NOT NULL REFERENCES matches(id),
  fn           text NOT NULL,
  tx_hash      bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  nonce        bigint,                                 -- null if the helper didn't say
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX relayer_submissions_match ON relayer_submissions (match_id);

-- When everything an abandoned match held was back with its owners in a final block. Without it, every restart would
-- search the chain again for payouts that are long final.
ALTER TABLE escrow_bindings ADD COLUMN returned_at timestamptz;
