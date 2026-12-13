-- Staff role scoping (audit round 2).
--
-- Several policies admitted "any active staff link at the gym". That includes
-- instructors, who are not admitted to the admin console, and in some cases
-- front desk and accountant on data the console reserves for owner/manager.
-- The server actions and pages gate correctly, but the anon key is public: a
-- signed-in staff member can call PostgREST directly with their own token, so
-- the policy is the real boundary. Each policy below is narrowed to the roles
-- the application already requires for the same data.
--
-- private.has_gym_role() already requires a verified privileged session.

-- 1. Expenses: the console's operations page and logExpense admit the admin
--    roles (owner, manager, front desk, accountant). Instructors could read,
--    insert, change and delete the gym's expense ledger.
drop policy if exists expenses_staff_all on public.expenses;
create policy expenses_admin_staff_all on public.expenses
  for all to authenticated
  using (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]))
  with check (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]));

-- 2. Equipment: same console roles may write. Reading stays open to all staff
--    (equipment_select_staff) — an instructor may need to know what is out of
--    service — but they could also edit and delete the register.
drop policy if exists equipment_staff_write on public.equipment;
create policy equipment_admin_staff_write on public.equipment
  for all to authenticated
  using (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]))
  with check (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]));

-- 3. Staff register: carries salary. salary_payments is owner/manager only and
--    so is writing this table, but every staff member could read every
--    colleague's salary. Now owner/manager, plus each person's own row.
drop policy if exists staff_select_scoped on public.staff;
create policy staff_select_scoped on public.staff
  for select to authenticated
  using (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    or (private.privileged_session_verified() and user_id = (select auth.uid()))
    or private.is_platform_admin()
  );

-- 4. Reminder logs: written and read by the console's reminders page (admin
--    roles). message_preview can carry a member's name and balance.
drop policy if exists reminder_logs_staff_insert on public.reminder_logs;
create policy reminder_logs_staff_insert on public.reminder_logs
  for insert to authenticated
  with check (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]));

drop policy if exists reminder_logs_select_staff on public.reminder_logs;
create policy reminder_logs_select_staff on public.reminder_logs
  for select to authenticated
  using (
    private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[])
    or private.is_platform_admin()
  );

-- 5. Class bookings: the gym-wide update policy let an instructor rewrite any
--    booking at the gym. Instructors keep bookings_instructor_update, which is
--    limited to the classes they teach; setBookingStatus requires admin roles.
drop policy if exists bookings_staff_update on public.class_bookings;
create policy bookings_staff_update on public.class_bookings
  for update to authenticated
  using (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]))
  with check (private.has_gym_role(gym_id, array['gym_owner', 'manager', 'front_desk', 'accountant']::public.user_role[]));

-- 6. WhatsApp inbox: the console's WhatsApp page and its actions require
--    owner/manager. Any staff member could read members' message bodies,
--    contact rows (including conversation state) and pending payment links.
--    Members keep access to their own contact and payment-intent rows.
drop policy if exists whatsapp_messages_select_staff on public.whatsapp_messages;
create policy whatsapp_messages_select_staff on public.whatsapp_messages
  for select to authenticated
  using (
    gym_id is not null
    and (
      private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
      or private.is_platform_admin()
    )
  );

drop policy if exists whatsapp_contact_gyms_select_staff on public.whatsapp_contact_gyms;
create policy whatsapp_contact_gyms_select_staff on public.whatsapp_contact_gyms
  for select to authenticated
  using (
    private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    or private.is_platform_admin()
  );

drop policy if exists whatsapp_contacts_select_scoped on public.whatsapp_contacts;
create policy whatsapp_contacts_select_scoped on public.whatsapp_contacts
  for select to authenticated
  using (
    profile_id = (select auth.uid())
    or private.is_platform_admin()
    or (
      active_gym_id is not null
      and private.has_gym_role(active_gym_id, array['gym_owner', 'manager']::public.user_role[])
    )
    or exists (
      select 1 from public.whatsapp_contact_gyms cg
      where cg.contact_id = whatsapp_contacts.id
        and private.has_gym_role(cg.gym_id, array['gym_owner', 'manager']::public.user_role[])
    )
  );

drop policy if exists whatsapp_payment_intents_select_staff on public.whatsapp_payment_intents;
create policy whatsapp_payment_intents_select_staff on public.whatsapp_payment_intents
  for select to authenticated
  using (
    member_id = (select auth.uid())
    or private.has_gym_role(gym_id, array['gym_owner', 'manager']::public.user_role[])
    or private.is_platform_admin()
  );
