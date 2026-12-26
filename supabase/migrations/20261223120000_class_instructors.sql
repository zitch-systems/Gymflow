-- The app can now say who teaches a class (class_schedules.instructor_id). Until now
-- nothing could set it, so these two gaps never mattered.

-- 1. Teaching a class gives an instructor its bookings, but the rule never asked
--    whether they still work at the gym. Someone who had left, was still a member there
--    and signed in as staff somewhere else would have kept them.
alter policy bookings_instructor_select on public.class_bookings using (
  private.has_gym_role(gym_id, array['instructor']::public.user_role[])
  and exists (
    select 1 from public.class_schedules cs
    where cs.id = class_bookings.class_schedule_id
      and cs.instructor_id = (select auth.uid())
  )
);
alter policy bookings_instructor_update on public.class_bookings
  using (
    private.has_gym_role(gym_id, array['instructor']::public.user_role[])
    and exists (
      select 1 from public.class_schedules cs
      where cs.id = class_bookings.class_schedule_id
        and cs.instructor_id = (select auth.uid())
    )
  )
  with check (
    private.has_gym_role(gym_id, array['instructor']::public.user_role[])
    and exists (
      select 1 from public.class_schedules cs
      where cs.id = class_bookings.class_schedule_id
        and cs.gym_id = class_bookings.gym_id
        and cs.instructor_id = (select auth.uid())
    )
  );

-- 2. An account that still taught a class couldn't be erased.
alter table public.class_schedules
  drop constraint class_schedules_instructor_id_fkey,
  add constraint class_schedules_instructor_id_fkey
    foreign key (instructor_id) references public.profiles(id) on delete set null;
alter table public.classes
  drop constraint classes_instructor_id_fkey,
  add constraint classes_instructor_id_fkey
    foreign key (instructor_id) references public.profiles(id) on delete set null;
