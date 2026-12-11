-- Remove anon table grants that came from Supabase's default privileges, not
-- from any migration.
--
-- Hosted Supabase grants every new table in `public` to anon, authenticated
-- and service_role. Three migrations granted their table to authenticated and
-- service_role only, and meant anon to have nothing:
--   checkin_codes        (20260708: "codes have no anonymous use")
--   gym_payout_accounts  (20260713: bank details for owners and managers)
--   gym_backups          (20260808: revoked anon's writes but not its read)
-- None of them revoked from anon, so live kept the default grant. The test
-- harness had no default privileges and so never showed it. The schema
-- fingerprint now compares table grants and the shadow DB copies the
-- defaults (test/setup/post-baseline.sql), which is how this surfaced.
--
-- Not an exposure: every policy on these tables is `to authenticated`, so RLS
-- already showed anon no rows. This puts the grant back in line with the
-- migrations' intent, so the table is closed even if a policy is later
-- widened to `public`.
revoke all on public.checkin_codes from anon;
revoke all on public.gym_payout_accounts from anon;
revoke all on public.gym_backups from anon;
