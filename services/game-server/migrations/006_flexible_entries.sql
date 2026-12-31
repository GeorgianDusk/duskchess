-- The original checks were unnamed. Restrict the lookup to the two tables in this schema.
DO $$
DECLARE
  old_check record;
BEGIN
  FOR old_check IN
    SELECT conrelid::regclass AS target, conname
      FROM pg_constraint
     WHERE contype = 'c'
       AND conrelid IN ('lobby_seeks'::regclass, 'escrow_bindings'::regclass)
       AND pg_get_constraintdef(oid) LIKE '%stake_lux%'
       AND pg_get_constraintdef(oid) ~ '\m2000000000\M'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', old_check.target, old_check.conname);
  END LOOP;
END $$;

-- A two-player prize must fit in a signed bigint. The contract can set lower limits.
ALTER TABLE lobby_seeks ADD CONSTRAINT lobby_seeks_entry_check
  CHECK ((kind = 'CASUAL' AND stake_lux = 0)
      OR (kind = 'STAKED' AND stake_lux BETWEEN 1 AND 4611686018427387903 AND creator_account IS NOT NULL));

ALTER TABLE escrow_bindings ADD CONSTRAINT escrow_bindings_entry_check
  CHECK (stake_lux BETWEEN 1 AND 4611686018427387903);
