-- WhatsApp channel audit fixes (schema half; the code half is in lib/whatsapp).
--
-- 1. Sign-out that stays signed out.
--    upsertContact re-matches an unlinked contact to a profile by phone number
--    on every inbound message. Signing out (or tapping "Not me") cleared
--    profile_id, and the very next message linked the same profile straight
--    back, so neither action did anything. autolink_blocked_profile_id records
--    the profile this number was detached from; the phone auto-link skips that
--    profile until the number proves itself through the Flow again
--    (linkContact clears the marker).
alter table public.whatsapp_contacts
  add column if not exists autolink_blocked_profile_id uuid;

do $$ begin
  if not exists (select 1 from pg_constraint where conname='whatsapp_contacts_autolink_blocked_profile_id_fkey' and conrelid='public.whatsapp_contacts'::regclass) then
    alter table public.whatsapp_contacts add constraint whatsapp_contacts_autolink_blocked_profile_id_fkey
      foreign key (autolink_blocked_profile_id) references public.profiles(id) on delete set null;
  end if;
end $$;

comment on column public.whatsapp_contacts.autolink_blocked_profile_id is
  'The profile this number was signed out of (or disowned with "Not me"). Phone-number auto-linking never re-attaches it; a Flow sign-in clears it.';

-- 2. Rotating door QR, per gym.
--    The printed WhatsApp door QR carries a static HMAC, so a photo of it
--    checks someone in from anywhere, forever. A gym can now switch to a live
--    QR shown on the check-in screen whose token changes every few minutes.
--    Off by default so posters already on walls keep working.
alter table public.gym_whatsapp_settings
  add column if not exists qr_rotating boolean not null default false;

comment on column public.gym_whatsapp_settings.qr_rotating is
  'When true, only the live, time-limited WhatsApp door QR from the staff check-in screen is accepted; the static printed QR stops working.';

-- 3. Which gyms a contact has talked to.
--    The staff inbox listed contacts by active_gym_id, which is mutable context:
--    a member who trains at two gyms, or simply typed another gym's code,
--    vanished from the first gym's inbox mid-conversation and its staff could no
--    longer read or answer them. This table records every gym a contact has
--    engaged with, and the inbox, RLS and the reply action read it instead.
create table if not exists public.whatsapp_contact_gyms (
  contact_id uuid not null,
  gym_id uuid not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

do $$ begin
  if not exists (select 1 from pg_constraint where conname='whatsapp_contact_gyms_pkey' and conrelid='public.whatsapp_contact_gyms'::regclass) then
    alter table public.whatsapp_contact_gyms add constraint whatsapp_contact_gyms_pkey primary key (contact_id, gym_id);
  end if;
  if not exists (select 1 from pg_constraint where conname='whatsapp_contact_gyms_contact_id_fkey' and conrelid='public.whatsapp_contact_gyms'::regclass) then
    alter table public.whatsapp_contact_gyms add constraint whatsapp_contact_gyms_contact_id_fkey
      foreign key (contact_id) references public.whatsapp_contacts(id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname='whatsapp_contact_gyms_gym_id_fkey' and conrelid='public.whatsapp_contact_gyms'::regclass) then
    alter table public.whatsapp_contact_gyms add constraint whatsapp_contact_gyms_gym_id_fkey
      foreign key (gym_id) references public.gyms(id) on delete cascade;
  end if;
end $$;

create index if not exists idx_whatsapp_contact_gyms_gym on public.whatsapp_contact_gyms (gym_id, last_seen_at desc);

-- Backfill from what we already know: the current context, and every gym a
-- logged message was stamped with.
insert into public.whatsapp_contact_gyms (contact_id, gym_id, first_seen_at, last_seen_at)
select id, active_gym_id, created_at, coalesce(last_inbound_at, updated_at, created_at)
from public.whatsapp_contacts
where active_gym_id is not null
on conflict (contact_id, gym_id) do nothing;

insert into public.whatsapp_contact_gyms (contact_id, gym_id, first_seen_at, last_seen_at)
select contact_id, gym_id, min(created_at), max(created_at)
from public.whatsapp_messages
where gym_id is not null
group by contact_id, gym_id
on conflict (contact_id, gym_id) do update
  set first_seen_at = least(public.whatsapp_contact_gyms.first_seen_at, excluded.first_seen_at),
      last_seen_at = greatest(public.whatsapp_contact_gyms.last_seen_at, excluded.last_seen_at);

alter table public.whatsapp_contact_gyms enable row level security;

drop policy if exists whatsapp_contact_gyms_select_staff on public.whatsapp_contact_gyms;
create policy whatsapp_contact_gyms_select_staff on public.whatsapp_contact_gyms
  as permissive for select to authenticated
  using (private.is_gym_staff(gym_id));

revoke all on public.whatsapp_contact_gyms from anon;
revoke insert, update, delete on public.whatsapp_contact_gyms from authenticated;
grant select on public.whatsapp_contact_gyms to authenticated;
grant all on public.whatsapp_contact_gyms to service_role;

-- Staff of ANY gym the contact has engaged with may read the contact row, not
-- only staff of whichever gym it happens to be pointed at right now.
drop policy if exists whatsapp_contacts_select_scoped on public.whatsapp_contacts;
create policy whatsapp_contacts_select_scoped on public.whatsapp_contacts
  as permissive for select to authenticated
  using (
    profile_id = (select auth.uid())
    or (active_gym_id is not null and private.is_gym_staff(active_gym_id))
    or exists (
      select 1 from public.whatsapp_contact_gyms cg
      where cg.contact_id = whatsapp_contacts.id
        and private.is_gym_staff(cg.gym_id)
    )
  );
