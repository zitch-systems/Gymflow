-- Crash records now say which gym they happened at, so the alert can name it.
--
-- The read policy let a gym's owner and managers see rows with their gym on
-- them. No row ever had one, and no page shows them. The rows hold our own code's
-- error text, so only GymFlow's operators may read them.
drop policy if exists client_errors_select_admin on public.client_errors;
create policy client_errors_select_admin
on public.client_errors
for select
to authenticated
using (private.is_platform_admin());
