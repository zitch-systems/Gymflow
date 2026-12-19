-- Audit O8: ineligible rows in the backup queue were never cleaned up.
--
-- enqueue_due_gym_backup_jobs and claim_due_gym_backup_jobs agree on which gyms
-- are eligible (backups on, gym not suspended/terminated), but nothing removed
-- a row whose gym stopped being eligible after it was queued. The claim skips
-- it, so it sat in the queue forever and tripped the 48-hour "backup queue is
-- overdue" alert on every run. The enqueue step (called at the start of every
-- worker pass) now drops those rows first. Body otherwise unchanged from
-- 20261002084957_operational_recovery.sql.

create or replace function public.enqueue_due_gym_backup_jobs()
returns integer
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare v_count integer;
begin
  if (select auth.jwt() ->> 'role') is distinct from 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  -- A row queued while the gym was eligible stays put when the owner turns
  -- backups off or the gym is suspended: the claim below skips it forever, and
  -- backupQueueHealth kept counting it, so after 48 hours every worker pass
  -- reported the queue as overdue for a gym with nothing to back up. Drop the
  -- waiting rows the claim would never take. A row mid-claim ('processing')
  -- is left for its worker, which already finishes an offline gym's job.
  delete from public.gym_backup_jobs q
   using public.gyms g
   where g.id = q.gym_id
     and q.status in ('queued', 'retry')
     and (
       coalesce(g.backup_frequency, '') not in ('daily', 'weekly', 'monthly')
       or coalesce(g.status, '') in ('suspended', 'terminated')
     );

  insert into public.gym_backup_jobs (gym_id, due_at)
  select g.id,
    case g.backup_frequency
      when 'daily' then coalesce(g.backup_last_run_at + interval '1 day', now())
      when 'weekly' then coalesce(g.backup_last_run_at + interval '7 days', now())
      when 'monthly' then coalesce(g.backup_last_run_at + interval '30 days', now())
      else now()
    end
  from public.gyms g
  where g.backup_frequency in ('daily', 'weekly', 'monthly')
    and coalesce(g.status, '') not in ('suspended', 'terminated')
    and (
      g.backup_last_run_at is null
      or (g.backup_frequency = 'daily' and g.backup_last_run_at <= now() - interval '12 hours')
      or (g.backup_frequency = 'weekly' and g.backup_last_run_at <= now() - interval '6 days 12 hours')
      or (g.backup_frequency = 'monthly' and g.backup_last_run_at <= now() - interval '29 days 12 hours')
    )
  on conflict (gym_id) do update set
    due_at = least(gym_backup_jobs.due_at, excluded.due_at),
    updated_at = now()
  where gym_backup_jobs.status in ('queued', 'retry');
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.enqueue_due_gym_backup_jobs() from public, anon, authenticated;
grant execute on function public.enqueue_due_gym_backup_jobs() to service_role;
