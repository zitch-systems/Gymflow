-- Deterministic fingerprint of the public schema, for the CI drift gate: run
-- against both the shadow DB (built from the repo's migrations) and the live
-- Supabase DB, then diff the outputs.
--
-- Two layers:
--   1. STRUCTURE — tables, columns, RLS flags, policy names+commands+roles,
--      index names, function signatures, trigger names, and the privileges
--      anon / authenticated / service_role hold on functions, tables, views,
--      columns and schemas. Catches missing or renamed objects (the drift class
--      that breaks a DR rebuild) and re-granted privileges that REVOKE-based
--      protections depend on.
--   2. BODIES — normalised hashes of policy expressions, function
--      definitions and view queries (with view options such as
--      security_invoker). A `drop policy` + `create policy` with the same name and
--      command is invisible to layer 1, which is exactly how three security
--      migrations once sat unapplied on the live project while this gate would
--      have reported no drift: the fixes rewrote policy predicates and function
--      bodies without changing a single name.
--
-- Layer 2 compares deparsed SQL between two servers, so the shadow Postgres
-- MUST be the same major version as the live project (both 17 today — see the
-- service image in .github/workflows/ci.yml). Extension-owned functions are
-- excluded: they are not repo-managed and their bodies track the extension
-- version, not our migrations.
--
-- Every section orders by the emitted line under the C collation (hence the
-- subquery wrapper — an ORDER BY expression can't see an output alias): the two
-- servers can have different default collations, which would reorder identical
-- content and read as a diff.

\pset tuples_only on
\pset format unaligned

select line from (
  select 'TABLE ' || c.relname || ' rls=' || c.relrowsecurity as line
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
) s order by line collate "C";

select line from (
  select 'COLUMN ' || table_name || '.' || column_name || ' ' || data_type || ' null=' || is_nullable as line
  from information_schema.columns
  where table_schema = 'public'
) s order by line collate "C";

select line from (
  select 'POLICY ' || tablename || '.' || policyname || ' cmd=' || coalesce(cmd, 'ALL') || ' roles=' || array_to_string(roles, ',') as line
  from pg_policies
  where schemaname = 'public'
) s order by line collate "C";

select line from (
  select 'INDEX ' || tablename || '.' || indexname as line
  from pg_indexes
  where schemaname = 'public'
) s order by line collate "C";

-- Functions cover `private` as well as `public`. The RBAC helpers
-- (has_gym_role / is_gym_staff / is_platform_admin) moved to `private` in
-- 20260731184722 and are called by ~20 RLS policies, so a redefined
-- is_platform_admin() there would hand out platform-admin reach across every
-- tenant while a public-only fingerprint reported no drift at all.
select line from (
  select 'FUNCTION ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as line
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'private')
) s order by line collate "C";

-- Who may EXECUTE those functions. Several migrations exist purely to revoke
-- anon's execute on SECURITY DEFINER helpers; a silently restored grant is a
-- privilege escalation that changes no name and no body, so neither of the
-- other layers would see it.
select line from (
  select 'FUNCTIONGRANT ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' ||
         g.grantee || '=' || has_function_privilege(g.grantee, p.oid, 'EXECUTE') as line
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated')) as g(grantee)
  where n.nspname in ('public', 'private')
    and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
) s order by line collate "C";

-- Who may read or write each table and view. Several protections in this repo
-- are REVOKE-based, not policy-based: a revoked table privilege (webhook_events,
-- platform_settings) or a column-level grant (account_deletion_requests) is
-- the whole guard. A re-granted privilege changes no name, no policy and no
-- function body, so without this section nothing would notice it.
--
-- Effective privileges, from has_table_privilege / has_column_privilege, so a
-- grant reaching a role through PUBLIC or role membership counts the same as a
-- direct one. MAINTAIN (Postgres 17+) is left out on purpose: GRANT ALL
-- includes it only on servers that know it, and it gives no data access.
-- Columns are listed only where they add something to the table-level line,
-- i.e. a column grant on a table where the role lacks that privilege
-- table-wide. One line per relation and role, privileges in a fixed order.
--
-- The shadow DB matches hosted Supabase's default privileges on tables and
-- sequences (test/setup/prereqs.sql). Without that, every table a migration
-- created without explicit grants would read as drift here.
select line from (
  select 'TABLEGRANT ' || n.nspname || '.' || c.relname || ' ' || g.grantee || '=' ||
         coalesce((
           select string_agg(p.priv, ',' order by p.ord)
           from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
                with ordinality as p(priv, ord)
           where has_table_privilege(g.grantee, c.oid, p.priv)
         ), '-') as line
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('anon'), ('authenticated'), ('service_role')) as g(grantee)
  where n.nspname in ('public', 'private')
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
) s order by line collate "C";

select line from (
  select 'COLUMNGRANT ' || n.nspname || '.' || c.relname || '.' || a.attname || ' ' || g.grantee || '=' ||
         string_agg(p.priv, ',' order by p.ord) as line
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  cross join (values ('anon'), ('authenticated'), ('service_role')) as g(grantee)
  cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) with ordinality as p(priv, ord)
  where n.nspname in ('public', 'private')
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
    and not has_table_privilege(g.grantee, c.oid, p.priv)
    and has_column_privilege(g.grantee, c.oid, a.attnum, p.priv)
  group by n.nspname, c.relname, a.attname, g.grantee
) s order by line collate "C";

-- Schema reach. private holds the SECURITY DEFINER helpers that RLS calls;
-- anon has no USAGE there by design (20260731184722).
select line from (
  select 'SCHEMAGRANT ' || n.nspname || ' ' || g.grantee || '=' ||
         has_schema_privilege(g.grantee, n.oid, 'USAGE') as line
  from pg_namespace n
  cross join (values ('anon'), ('authenticated'), ('service_role')) as g(grantee)
  where n.nspname in ('public', 'private')
) s order by line collate "C";

select line from (
  select 'TRIGGER ' || c.relname || '.' || t.tgname as line
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and not t.tgisinternal
) s order by line collate "C";

-- Layer 2: bodies. Normalise CRLF and runs of whitespace before hashing, so a
-- migration reformatted on a different platform doesn't read as drift. The hash
-- names the object that changed; `git log -S` on the policy/function name finds
-- what it should be.

select line from (
  select 'POLICYBODY ' || c.relname || '.' || p.polname || ' ' ||
         md5(regexp_replace(
               replace(coalesce(pg_get_expr(p.polqual, p.polrelid), '') || '|' ||
                       coalesce(pg_get_expr(p.polwithcheck, p.polrelid), ''), E'\r', ''),
               '\s+', ' ', 'g')) as line
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
) s order by line collate "C";

select line from (
  select 'FUNCTIONBODY ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' ||
         md5(regexp_replace(replace(pg_get_functiondef(p.oid), E'\r', ''), '\s+', ' ', 'g')) as line
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'private')
    and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
) s order by line collate "C";

-- Views and materialized views: the query and the options. A view runs as its
-- owner unless security_invoker is on, so dropping that option (or
-- security_barrier) turns RLS off for everyone who can read the view. That is
-- how pricing_plans showed anon every gym's plans until 20261211120100. Options
-- are sorted so storage order doesn't matter; the query is hashed like the
-- other bodies. Column names and types are already in the COLUMN section.
select line from (
  select 'VIEW ' || n.nspname || '.' || c.relname ||
         ' kind=' || case c.relkind when 'm' then 'materialized' else 'view' end ||
         ' options=' || coalesce((
           select string_agg(o, ',' order by o collate "C") from unnest(c.reloptions) as o
         ), '-') || ' ' ||
         md5(regexp_replace(replace(pg_get_viewdef(c.oid), E'\r', ''), '\s+', ' ', 'g')) as line
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'private')
    and c.relkind in ('v', 'm')
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
) s order by line collate "C";

-- Managed Storage policies are part of the release contract. Legacy policies
-- may remain for other buckets, but these restrictive guards must dominate
-- every permissive policy for GymFlow assets and backups.
select line from (
  select 'STORAGEPOLICY ' || p.policyname || ' cmd=' || p.cmd ||
         ' mode=' || p.permissive || ' roles=' || array_to_string(p.roles, ',') || ' ' ||
         md5(regexp_replace(replace(coalesce(p.qual,'') || '|' ||
              coalesce(p.with_check,''), E'\r',''), '\s+', ' ', 'g')) as line
  from pg_policies p
  where p.schemaname='storage' and p.tablename='objects'
    and p.policyname in (
      'gym_assets_tenant_select','gym_assets_tenant_insert',
      'gym_assets_tenant_update','gym_assets_tenant_delete',
      'gym_backups_owner_manager_read',
      'gym_storage_guard_select','gym_storage_guard_insert',
      'gym_storage_guard_update','gym_storage_guard_delete')
) s order by line collate "C";
