-- D5 minor fixes before G3 (Codex r8 W1–W5, owner 2026-12-12 「发布前修」).

-- Codex r8 W4: a function that runs as its owner (SECURITY DEFINER) is run only by a role it is granted to. PostgreSQL gives
-- PUBLIC EXECUTE on every new function; 002, 006 and 007 revoked it on the ones called by name, not on these trigger
-- functions, so a run role could attach one to a temporary table of its own and run it as the owner on rows of its choosing.
-- A trigger fires whoever writes the row (EXECUTE is checked only when the trigger is made), so the tables they guard are
-- unchanged. The whole class: every SECURITY DEFINER function in 006 and 007 that kept PUBLIC EXECUTE.
REVOKE ALL ON FUNCTION demo_run_kept(), demo_account_made(), demo_boundary_guard(), demo_import_guard(), demo_pack_guard(), closing_inputs_touched(),
  relationship_end_born() FROM PUBLIC;
