-- Persist prolonged-outage abort decisions across failed startups.
ALTER TABLE matches
  ADD COLUMN outage_abort boolean NOT NULL DEFAULT false;
