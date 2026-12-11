-- Members could read their gym's settlement bank account, Paystack subaccount
-- / customer / subscription codes, the platform commission terms and the CAC
-- registration through gyms_select_scoped, which grants a member the whole
-- row. RLS cannot hide columns, so the end-user role now holds SELECT only on
-- the columns every gym surface needs; the private columns are read by owners,
-- managers and platform admins through gym_private_settings() below, and by
-- server code on the service role (unchanged).
--
-- Kept readable on purpose: subscription_status / subscription_plan /
-- trial_ends_at / subscription_current_period_end / subscription_billing_cycle.
-- They are the gym's GymFlow plan state, not credentials, and every admin
-- role's console gate (gymBillingState) is computed from them.
--
-- A new gyms column is NOT readable by end users until it is added to the
-- grant below. That is the safe default; add public columns explicitly.
-- PostgREST select('*') / embeds gyms(*) on this table fail for end users;
-- the app selects explicit columns (lib/gym-columns.ts).

revoke select on public.gyms from anon, authenticated;

grant select (
  id, name, slug, description, logo_url, address, city, state, country, phone,
  email, website, status, trial_ends_at, subscription_status, created_at,
  updated_at, timezone, currency, max_members, subscription_plan, tagline,
  hero_image_url, landing_enabled, landing_content, instructor_revenue_share_pct,
  brand_color, subscription_current_period_end, member_freeze_enabled, amenities,
  instagram_posts, integrations, social_links, gallery_urls,
  notif_class_reminders, notif_renewal_nudges, notif_payment_receipts,
  payouts_locked, member_code, notif_membership_updates, two_factor_required,
  accent_color, accent_ink, capacity, day_pass_price, joining_fee,
  backup_frequency, backup_email, backup_last_run_at, subscription_billing_cycle,
  legacy_full_access
) on public.gyms to authenticated;

-- Owners, managers and platform admins: the private columns for the given
-- gyms. A gym the caller is not owner/manager of yields no row (a member or
-- front-desk session gets nothing), and nothing at all without a verified
-- privileged session (has_gym_role and is_platform_admin both require it).
create or replace function public.gym_private_settings(p_gym_ids uuid[])
returns table (
  id uuid,
  bank_code text,
  bank_name text,
  account_number text,
  account_name text,
  paystack_subaccount_code text,
  paystack_customer_code text,
  paystack_subscription_code text,
  paystack_sync_error text,
  paystack_sync_checked_at timestamptz,
  payout_name_match_override boolean,
  platform_commission_pct numeric,
  platform_commission_mode text,
  platform_commission_fixed_amount numeric,
  cac_number text,
  cac_certificate_path text
)
language sql
stable
security definer
set search_path = public, private, pg_temp
as $$
  select g.id, g.bank_code, g.bank_name, g.account_number, g.account_name,
         g.paystack_subaccount_code, g.paystack_customer_code,
         g.paystack_subscription_code, g.paystack_sync_error,
         g.paystack_sync_checked_at, g.payout_name_match_override,
         g.platform_commission_pct, g.platform_commission_mode,
         g.platform_commission_fixed_amount, g.cac_number, g.cac_certificate_path
  from public.gyms g
  where g.id = any(p_gym_ids)
    and (
      private.is_platform_admin()
      or private.has_gym_role(g.id, array['gym_owner', 'manager']::public.user_role[])
    )
$$;

revoke all on function public.gym_private_settings(uuid[]) from public, anon;
grant execute on function public.gym_private_settings(uuid[]) to authenticated, service_role;
