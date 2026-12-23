'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { CreditCard, Lock, AlertCircle, Repeat, CalendarClock, UserRoundCheck } from 'lucide-react';
import { fmtNaira, fmtDate, daysLeft } from '@/lib/format';
import { startRenewal } from '@/lib/actions/renew';
import { startAutoRenewal } from '@/lib/actions/member-billing';
import { planBadges, planLength, planPeriodLabel, projectRenewalEnd, renewalBase, renewsEvery } from '@/lib/plan-duration';
import { offersTrainer, trainerAddonPrice, planTotalPrice } from '@/lib/plan-addon';
import { callAction } from '@/lib/use-server-action';

export type Plan = {
  id: string; name: string; price: number; duration_days: number | null; duration_months: number; description: string | null;
  trainer_addon_enabled?: boolean | null; trainer_addon_price?: number | null;
};

// Plan picker — real plans from the server page. "Pay" starts a Paystack
// checkout (startRenewal → authorization_url); the renew callback + webhook
// record the payment and extend the subscription. The auto-renew toggle
// switches to startAutoRenewal, which creates a Paystack Subscription for
// recurring billing (member-sub-fulfill.ts handles the recurring events).
// `currentEnd` is the member's current subscription end date (ISO, or null when
// lapsed/none). A purchase always stacks onto the NEXT period — see
// projectRenewalEnd — so we preview the resulting coverage for the picked plan,
// making clear the member is buying the next period, not the one they're in.
// Said once, next to the tick, because it's the question a member has the
// moment they consider it: they're buying trainer time, not choosing a person.
const gymAssignsNote = 'Your gym matches you with a trainer after you pay';

export function RenewPicker({
  plans,
  currentEnd = null,
  currentStart = null,
  scheduled = false,
  frozen = false,
  currentPlanId = null,
  autoRenewOn = false,
}: {
  plans: Plan[];
  currentEnd?: string | null;
  currentStart?: string | null;
  scheduled?: boolean;
  /** Frozen now: the days added at the end of the freeze move every date later. */
  frozen?: boolean;
  /** The plan the member is on now — preselected so a renewal doesn't silently switch plans. */
  currentPlanId?: string | null;
  autoRenewOn?: boolean;
}) {
  const [picked, setPicked] = useState((plans.find((p) => p.id === currentPlanId) ?? plans[0])?.id ?? '');
  const [autoRenew, setAutoRenew] = useState(false);
  // Opting into the gym's private-trainer add-on. Kept per-picker rather than
  // per-plan: switching to a plan that doesn't offer one must not carry a stale
  // tick along, and `withTrainer` below is what actually gates it.
  const [wantTrainer, setWantTrainer] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const sel = plans.find((p) => p.id === picked) ?? plans[0];

  const canAddTrainer = offersTrainer(sel);
  const withTrainer = canAddTrainer && wantTrainer;
  const addonPrice = trainerAddonPrice(sel);
  const total = sel ? planTotalPrice(sel, withTrainer) : 0;

  // Only for a plan whose length Paystack can charge for by itself, and not when
  // it is on already: both are refused at checkout.
  const renews = sel && !autoRenewOn ? renewsEvery(sel) : null;
  const recurring = autoRenew && renews !== null;

  const activeUntil = currentEnd && daysLeft(currentEnd) > 0 ? currentEnd : null;
  const from = sel ? fmtDate(renewalBase(currentEnd).toISOString().slice(0, 10)) : null;
  const to = sel ? fmtDate(projectRenewalEnd(currentEnd, sel).toISOString().slice(0, 10)) : null;

  function pay() {
    if (!sel) return;
    setErr(null);
    start(async () => {
      const res = await callAction(() => (recurring ? startAutoRenewal : startRenewal)(sel.id, withTrainer));
      if (res.ok) window.location.href = res.url; // → Paystack checkout
      else setErr(res.error);
    });
  }

  const badges = planBadges(plans);

  return (
    <div>
      {plans.map((p) => {
        const badge = badges.get(p.id);
        return (
          <button key={p.id} type="button" className={`rplan${picked === p.id ? ' on' : ''}`} onClick={() => setPicked(p.id)} style={{ width: '100%', textAlign: 'left' }} aria-pressed={picked === p.id}>
            <span className="rk" aria-hidden />
            <div className="info">
              <strong>{p.name}{badge && <span className={`gf-badge gf-badge-${badge.best ? 'accent' : 'brand'}`} style={{ marginLeft: 4 }}>{badge.label}</span>}</strong>
              <small>{p.description || `Covers ${planLength(p)}`}</small>
            </div>
            <div className="pr">{fmtNaira(p.price)}<small>{planPeriodLabel(p)}</small></div>
          </button>
        );
      })}
      {sel && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9, margin: '14px 2px 2px', padding: '11px 13px', borderRadius: 'var(--gf-radius-sm)', background: 'var(--gf-brand-soft)', border: '1px solid var(--gf-border-glow)', fontSize: '0.83rem', lineHeight: 1.45 }}>
        <CalendarClock strokeWidth={1.9} size={16} style={{ flexShrink: 0, marginTop: 1, color: 'var(--gf-brand-ink)' }} />
          <span>
            {activeUntil && (scheduled && currentStart
              ? <>Your membership starts <strong>{fmtDate(currentStart)}</strong> and runs to <strong>{fmtDate(activeUntil)}</strong>. </>
              : <>You&rsquo;re covered until <strong>{fmtDate(activeUntil)}</strong>. </>)}
            {sel.name} {activeUntil ? 'adds' : 'gives you'} {planLength(sel)}: <strong>{from}</strong>{to !== from && <> to <strong>{to}</strong></>}.
            {frozen && ' Your frozen days are added on top when the freeze ends.'}
          </span>
        </div>
      )}
      {canAddTrainer && (
        // The gym offers a private trainer on this plan. Off by default — it's
        // an extra the member chooses, so it must never be a charge they have
        // to notice and remove.
        <label className="rtrainer">
          <input type="checkbox" checked={wantTrainer} onChange={(e) => setWantTrainer(e.target.checked)} />
          <UserRoundCheck strokeWidth={1.9} size={16} />
          <span className="rtrainer-tx">
            <strong>Add a private trainer</strong>
            <small>{gymAssignsNote}</small>
          </span>
          <span className="rtrainer-pr">{addonPrice > 0 ? `+${fmtNaira(addonPrice)}` : 'Included'}</span>
        </label>
      )}
      {autoRenewOn ? (
        <p style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '14px 4px 4px', fontSize: '0.86rem' }}>
          <Repeat strokeWidth={1.9} size={15} style={{ flexShrink: 0 }} />
          <span>Auto-renew is on. You can turn it off in <Link href="/dashboard/profile">your profile</Link>.</span>
        </p>
      ) : renews && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '14px 4px 4px', cursor: 'pointer', fontSize: '0.86rem' }}>
          <input type="checkbox" checked={recurring} onChange={(e) => setAutoRenew(e.target.checked)} style={{ margin: 0 }} />
          <Repeat strokeWidth={1.9} size={15} style={{ flexShrink: 0 }} />
          <span>Auto-renew: pay {fmtNaira(total)} now and {renews}, until you turn it off in your profile</span>
        </label>
      )}
      {withTrainer && addonPrice > 0 && sel && (
        // Two numbers went into this total; showing only the sum leaves the
        // member checking our arithmetic against the plan price they just read.
        <div className="rtotal">
          <span>{sel.name}<b>{fmtNaira(sel.price)}</b></span>
          <span>Private trainer<b>+{fmtNaira(addonPrice)}</b></span>
          <span className="rtotal-sum">Total<b>{fmtNaira(total)}</b></span>
        </div>
      )}
      {err && <p role="alert" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-danger)', fontSize: '0.84rem', margin: '12px 0 0' }}><AlertCircle size={15} strokeWidth={2} /> {err}</p>}
      <button className="gf-btn gf-btn-primary gf-btn-full gf-btn-lg" style={{ marginTop: 8 }} onClick={pay} disabled={!sel || pending}>
        <CreditCard strokeWidth={1.9} style={{ width: 18, height: 18 }} /> {pending ? 'Starting checkout…' : `Pay ${sel ? fmtNaira(total) : ''} with Paystack`}
      </button>
      <div className="paysafe"><Lock strokeWidth={1.9} /> Secured by Paystack</div>
    </div>
  );
}
