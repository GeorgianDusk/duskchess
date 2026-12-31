-- How many draws each player has offered in this game. In memory alone, a restart would hand out three new ones.
ALTER TABLE matches
  ADD COLUMN white_draw_offers smallint NOT NULL DEFAULT 0 CHECK (white_draw_offers BETWEEN 0 AND 3),
  ADD COLUMN black_draw_offers smallint NOT NULL DEFAULT 0 CHECK (black_draw_offers BETWEEN 0 AND 3);
