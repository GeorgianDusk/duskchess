-- Track when an escrow binding was observed on chain and index abandoned bindings for reclaim pagination.
ALTER TABLE escrow_bindings
  ADD COLUMN IF NOT EXISTS seen_on_chain_at timestamptz;

CREATE INDEX IF NOT EXISTS escrow_bindings_abandoned_reclaim_idx
  ON escrow_bindings (contract_id, updated_at, match_id)
  WHERE state = 'ABANDONED' AND returned_at IS NULL;
