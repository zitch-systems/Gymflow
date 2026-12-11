-- account_deletion_events is the audit trail of a deletion request's status
-- changes. 20261002211108 granted service_role only SELECT and INSERT, but the
-- table was created after Supabase's default privileges were in place, so
-- service_role also received UPDATE, DELETE, TRUNCATE, REFERENCES and TRIGGER.
-- A leaked service key, or a bug in a server path, could then rewrite or wipe
-- the trail.
--
-- No app code reads or writes the table directly: the only writer is
-- private.review_account_deletion_request (SECURITY DEFINER, runs as the
-- owner). Keep SELECT and
-- INSERT as the original migration intended; the rest goes. The table owner
-- (and so the ON DELETE RESTRICT foreign key check) is unaffected.

revoke update, delete, truncate, references, trigger
  on public.account_deletion_events from service_role;

-- The table is append-only for every API role, not just the service role.
revoke all on public.account_deletion_events from public, anon, authenticated;
