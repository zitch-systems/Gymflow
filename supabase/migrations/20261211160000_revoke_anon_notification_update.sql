-- Live drift found by the first post-merge grant fingerprint: anon still held
-- table-level UPDATE on public.notifications. The baseline revokes it (RLS
-- already denies anon writes), but live never received that revoke. Bring
-- live in line with the checked-in schema.
revoke update on public.notifications from anon;
