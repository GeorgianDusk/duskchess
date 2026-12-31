ALTER TABLE sessions
  ADD COLUMN avatar text CHECK (avatar IN ('elf','dwarf','wizard','halfling','ent')),
  ADD CONSTRAINT sessions_handle_length CHECK (char_length(handle) BETWEEN 3 AND 20);
