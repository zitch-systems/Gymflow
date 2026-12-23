import { dataUnavailable, requireApiMember, json, corsPreflight } from '@/lib/api-app';
import { daysLeft, watDateISO } from '@/lib/format';
import { membershipDisplayState } from '@/lib/membership-display';
import { offersTrainer, trainerAddonPrice, planTotalPrice } from '@/lib/plan-addon';
import { planIntervalFor } from '@/lib/plan-duration';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export function OPTIONS() {
  return corsPreflight();
}

type Plan = {
  id: string; name: string; price: number | null; description: string | null;
  duration_days: number | null; duration_months: number | null;
  trainer_addon_enabled: boolean | null; trainer_addon_price: number | null;
};

// GET /api/app/plans — what this gym sells, and where the member currently
// stands. Every price the app shows comes from lib/plan-addon.ts, the same
// arithmetic the checkout initializes and fulfilment re-derives against: a
// second copy on the device is how a member gets quoted one number and charged
// another.
export async function GET(req: Request) {
  const auth = await requireApiMember(req);
  if (!auth.ok) return auth.res;
  const { supabase, user, gym } = auth.ctx;

  try {
    const results = await Promise.all([
      supabase.from('membership_plans')
        .select('id, name, price, duration_days, duration_months, description, trainer_addon_enabled, trainer_addon_price')
        .eq('gym_id', gym.id).eq('is_active', true).order('price', { ascending: true }),
      supabase.from('member_subscriptions')
        .select('start_date, end_date, plan_id, status, auto_debit_enabled, membership_plans(name)')
        .eq('member_id', user.id).eq('gym_id', gym.id).in('status', ['active', 'past_due', 'paused', 'pause_requested'])
        .order('end_date', { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (results.some((result) => result.error)) return dataUnavailable(results.find((result) => result.error)?.error);
    const [{ data: plans }, { data: sub }] = results;

    const remaining = sub?.end_date ? daysLeft(sub.end_date) : 0;
    const displayState = sub ? membershipDisplayState({
      status: sub.status, startDate: sub.start_date, daysRemaining: remaining, today: watDateISO(),
    }) : null;

    return json({
      plans: ((plans ?? []) as Plan[]).map((p) => ({
        id: p.id,
        name: p.name,
        price: Number(p.price ?? 0),
        description: p.description,
        duration_days: p.duration_days,
        // A plan sold by the day still has a 1 in its months column. Apps already
        // installed look at the months first, and called a week "1 month".
        duration_months: p.duration_days ? null : p.duration_months,
        auto_renew_available: Boolean(planIntervalFor(p.duration_days, p.duration_months)),
        trainer_addon: offersTrainer(p)
          ? { available: true, price: trainerAddonPrice(p), total_with_trainer: planTotalPrice(p, true) }
          : { available: false, price: 0, total_with_trainer: Number(p.price ?? 0) },
        is_current: (displayState === 'active' || displayState === 'freeze_pending') && sub?.plan_id === p.id,
        is_scheduled: displayState === 'scheduled' && sub?.plan_id === p.id,
      })),
      current: sub
        ? {
            plan_name: (sub as unknown as { membership_plans: { name: string } | null }).membership_plans?.name ?? null,
            start_date: sub.start_date,
            end_date: sub.end_date,
            days_left: remaining,
            display_state: displayState,
            auto_renew: sub.auto_debit_enabled === true,
          }
        : null,
    });
  } catch (e) {
    return dataUnavailable(e);
  }
}
