'use client';

import { UserPlus, Check, AlertCircle, KeyRound, Mail } from 'lucide-react';
import { CopyButton } from '@/components/ui/copy-button';
import { provisionGym, type OnboardState } from '@/lib/actions/onboard';
import { PLATFORM_PLANS, PLAN_TIERS, DEFAULT_CYCLE, CYCLE_SUFFIX, planPrice } from '@/lib/platform-plans';
import { fmtNaira } from '@/lib/format';
import { GYM_NAME_MAX } from '@/lib/tenant';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const initial: OnboardState = { ok: false, error: null };

// Built from the catalogue: a hardcoded tier that no longer exists would be
// rejected by the gyms_subscription_plan_valid check constraint at insert time.
const PLAN_OPTIONS = PLAN_TIERS.map((tier) => ({
  tier,
  label: `${PLATFORM_PLANS[tier].name} — ${fmtNaira(Math.round(planPrice(tier, DEFAULT_CYCLE).amountKobo / 100))}${CYCLE_SUFFIX[DEFAULT_CYCLE]}`,
}));

export function OnboardForm() {
  const [state, action, pending] = useServerAction(provisionGym, initial);
  const keep = useKeepFormValues(state);

  return (
    <form {...keep} className="panel" action={action}>
      <div className="panel-title">Gym details</div>
      <div className="panel-desc">The basics — we provision the subdomain instantly.</div>
      <div className="frow">
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-name">Gym name</label><input id="onboard-name" className="gf-input" name="name" maxLength={GYM_NAME_MAX} placeholder="e.g. Summit Fitness" required /></div>
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-slug">Subdomain</label><input id="onboard-slug" className="gf-input" name="slug" maxLength={40} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="summit" required /></div>
      </div>
      <div className="frow">
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-city">City</label><input id="onboard-city" className="gf-input" name="city" maxLength={120} placeholder="Lagos" /></div>
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-plan">Plan</label><select id="onboard-plan" className="gf-select" name="plan">{PLAN_OPTIONS.map((p) => <option key={p.tier} value={p.tier}>{p.label}</option>)}</select></div>
      </div>
      <div className="frow">
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-owner-name">Owner name</label><input id="onboard-owner-name" className="gf-input" name="owner_name" maxLength={120} autoComplete="off" placeholder="Owner full name" required /></div>
        <div className="gf-form-group"><label className="gf-form-label" htmlFor="onboard-owner-email">Owner email</label><input id="onboard-owner-email" className="gf-input" type="email" name="owner_email" maxLength={254} autoComplete="off" placeholder="owner@gym.ng" required /></div>
      </div>
      {state.error && <p role="alert" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-danger)', fontSize: '0.84rem', margin: '0 0 12px' }}><AlertCircle size={15} strokeWidth={2} /> {state.error}</p>}
      {state.ok && <p role="status" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-brand)', fontSize: '0.84rem', margin: '0 0 12px' }}><Check size={15} strokeWidth={2.4} style={{ flexShrink: 0 }} /> {state.message}</p>}
      {state.ok && state.tempPassword && (
        <div className="staff-creds" style={{ marginBottom: 14 }}>
          <div className="staff-cred"><Mail size={15} strokeWidth={2} /><span>Email</span><code>{state.email}</code></div>
          <div className="staff-cred" style={{ marginTop: 8 }}><KeyRound size={15} strokeWidth={2} /><span>Temporary password</span><code>{state.tempPassword}</code></div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
            <CopyButton value={`Email: ${state.email}\nPassword: ${state.tempPassword}`} label="Copy sign-in details" />
          </div>
          <p className="addmember-note">Only the owner needs these, and only if the email doesn’t arrive. They won’t be shown again.</p>
        </div>
      )}
      <button className="gf-btn gf-btn-primary" style={{ marginTop: 6 }} type="submit" disabled={pending}>
        <UserPlus strokeWidth={1.9} size={16} /> {pending ? 'Provisioning…' : 'Provision gym'}
      </button>
    </form>
  );
}
