import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { loadAll } from '@/lib/load';
import { daysLeft, daysUntilDate, endsInPhrase, fmtDate, watDateISO } from '@/lib/format';
import { bookedFreeze, membershipDisplayState } from '@/lib/membership-display';
import { RenewPicker, type Plan } from './renew-picker';

export const metadata = { title: 'Renew membership' };

export default async function RenewPage() {
  const { user, gym } = await requireMember();
  const supabase = await createClient();

  const [{ data: plans }, { data: sub }] = await loadAll([
    supabase.from('membership_plans')
      .select('id, name, price, duration_days, duration_months, description, trainer_addon_enabled, trainer_addon_price')
      .eq('gym_id', gym.id).eq('is_active', true).order('price', { ascending: true }),
    supabase.from('member_subscriptions')
      .select('start_date, end_date, plan_id, status, pause_start, pause_end, auto_debit_enabled, membership_plans(name)')
      .eq('member_id', user.id).eq('gym_id', gym.id).in('status', ['active', 'past_due', 'paused', 'pause_requested'])
      .order('end_date', { ascending: false }).limit(1).maybeSingle(),
  ]);

  const remaining = sub?.end_date ? daysLeft(sub.end_date) : 0;
  const displayState = sub ? membershipDisplayState({
    status: sub.status, startDate: sub.start_date, daysRemaining: remaining, today: watDateISO(),
  }) : null;
  const curPlan = (sub as unknown as { membership_plans: { name: string } | null })?.membership_plans?.name ?? null;
  const context = displayState === 'scheduled'
    ? `Your ${curPlan ?? 'membership'} starts ${fmtDate(sub!.start_date)}. Paying now adds another period after it.`
    : displayState === 'active'
      ? sub!.auto_debit_enabled && sub!.status === 'active'
        ? `Your ${curPlan ?? 'membership'} renews automatically on ${fmtDate(sub!.end_date)}. A payment now adds another period after that.`
        : `Your ${curPlan ?? 'membership'} ends ${endsInPhrase(daysUntilDate(sub!.end_date))}. Renew early and the new days are added after that.`
      : displayState === 'frozen'
        ? `Your ${curPlan ?? 'membership'} is frozen. A payment adds another period after your current term.`
        : displayState === 'freeze_pending'
          ? `Your ${curPlan ?? 'membership'} ends ${endsInPhrase(daysUntilDate(sub!.end_date))}, and the gym is deciding on your freeze. A payment adds another period after that.`
          : sub?.end_date
            ? `Your ${curPlan ?? 'membership'} ended on ${fmtDate(sub.end_date)}. Pick a plan to keep training at ${gym.name}.`
            : `Pick a plan to start training at ${gym.name}.`;

  return (
    <section className="view on" data-v="renew">
      <div className="mhead" style={{ justifyContent: 'space-between', paddingBottom: 10 }}>
        <Link href="/dashboard/wallet" className="icon-btn" style={{ width: 34, height: 34 }} aria-label="Back to wallet"><ArrowLeft strokeWidth={1.9} /></Link>
        <h1 className="htitle">Renew membership</h1>
        <span style={{ width: 34 }} />
      </div>

      <p style={{ color: 'var(--gf-text-secondary)', fontSize: '0.88rem', margin: '0 0 16px' }}>{context}</p>

      {(plans ?? []).length === 0 ? (
        <div className="empty"><div className="eic" /><h2>No plans available</h2><p>This gym hasn&apos;t published any plans yet.</p></div>
      ) : (
        <RenewPicker
          plans={(plans ?? []) as Plan[]}
          currentEnd={displayState && displayState !== 'expired' ? (sub?.end_date ?? null) : null}
          currentStart={sub?.start_date ?? null}
          scheduled={displayState === 'scheduled'}
          frozen={displayState === 'frozen' || (displayState === 'active' && bookedFreeze(sub) !== null)}
          currentPlanId={sub?.plan_id ?? null}
          autoRenewOn={sub?.auto_debit_enabled === true}
        />
      )}
    </section>
  );
}
