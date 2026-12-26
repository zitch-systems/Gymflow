'use client';

import Image from 'next/image';
import Link from 'next/link';
import { Mail, Lock, User, Phone, ArrowRight, AlertCircle, Dumbbell, UserRoundCheck } from 'lucide-react';
import { joinAsNew, joinAsCurrent, type JoinState } from '@/lib/actions/join';
import { fmtNaira } from '@/lib/format';
import { offersTrainer, trainerAddonPrice } from '@/lib/plan-addon';
import { PasswordInput } from '@/components/ui/password-input';
import { planPeriodLabel } from '@/lib/plan-duration';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const initial: JoinState = { error: null };

// Gym invite landing — create a member account (or join with the signed-in
// one) linked to this gym.
export type JoinPlan = {
  name: string; price: number | null; duration_months: number | null; duration_days?: number | null;
  trainer_addon_enabled?: boolean | null; trainer_addon_price?: number | null;
};

/** A class picked on the landing page's timetable, already checked to be one of this gym's active slots. */
export type JoinClass = { id: string; name: string; when: string };

export function JoinClient({ slug, gymName, logoUrl, currentEmail, plan = null, joinClass = null, can }: {
  slug: string; gymName: string; logoUrl: string | null; currentEmail: string | null; plan?: JoinPlan | null; joinClass?: JoinClass | null;
  /** What members of this gym can do online (membersCan). */
  can: { useApp: boolean; book: boolean };
}) {
  const [newState, newAction, newPending] = useServerAction(joinAsNew, initial);
  const newKeep = useKeepFormValues(newState);
  const [curState, curAction, curPending] = useServerAction(joinAsCurrent, initial);
  const curKeep = useKeepFormValues(curState);

  return (
    <div className="auth-shell" style={{ gridTemplateColumns: '1fr' }}>
      <main id="main-content" className="formside">
        <div className="formcard">
          <span className="brand" style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
            {logoUrl ? (
              <Image src={logoUrl} alt="" width={34} height={34} style={{ borderRadius: 9, objectFit: 'cover' }} />
            ) : (
              <span className="gf-avatar gf-avatar-md" style={{ background: 'var(--gf-brand-soft)', color: 'var(--gf-brand)' }}><Dumbbell size={17} strokeWidth={1.9} /></span>
            )}
            <span className="brand-tx">{gymName}</span>
          </span>
          <h1>Join {gymName}</h1>
          <p className="lede">
            Create your member account to {can.useApp ? `check in${can.book ? ', book classes' : ''} and renew` : 'pay for your membership and see your receipts'} from your phone.
          </p>

          {plan && (
            // Honest about what this screen does: it creates the account. The
            // plan is paid for afterwards, from the dashboard — saying
            // otherwise would promise a charge that isn't happening here.
            <p className="join-plan">
              <span>Chosen plan</span>
              <b>{plan.name}{plan.price != null && <> · {fmtNaira(Number(plan.price))} {planPeriodLabel(plan)}</>}</b>
              {offersTrainer(plan) && (
                // Flagged here, not just on the landing page, because the tick
                // itself appears at checkout — this is the last screen before
                // that, and a surprise line item is a worse first impression
                // than a heads-up.
                <small style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <UserRoundCheck size={13} strokeWidth={1.9} style={{ flexShrink: 0 }} />
                  {trainerAddonPrice(plan) > 0
                    ? <>Optional private trainer: +{fmtNaira(trainerAddonPrice(plan))} — you choose at checkout.</>
                    : <>Includes an optional private trainer — you choose at checkout.</>}
                </small>
              )}
              <small>Create your account first — you can pay for this plan from your dashboard straight after.</small>
            </p>
          )}

          {joinClass && (
            // Same honesty as the plan: joining doesn't book the spot. It takes
            // them to the class page, where Book checks capacity and their
            // membership like any other booking.
            <p className="join-plan">
              <span>Chosen class</span>
              <b>{joinClass.name}{joinClass.when && <> · {joinClass.when}</>}</b>
              <small>{currentEmail ? 'Join' : 'Create your account'} and we&apos;ll take you straight to it to book your spot.</small>
            </p>
          )}

          {currentEmail ? (
            <form {...curKeep} action={curAction} aria-busy={curPending}>
              <input type="hidden" name="slug" value={slug} />
              {joinClass && <input type="hidden" name="class_id" value={joinClass.id} />}
              <p style={{ fontSize: '0.9rem', margin: '0 0 14px' }}>You&apos;re signed in as <strong>{currentEmail}</strong>.</p>
              {curState.error && (
                <p role="alert" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-danger)', fontSize: '0.84rem', margin: '0 0 14px' }}>
                  <AlertCircle size={15} strokeWidth={2} style={{ flexShrink: 0 }} /> {curState.error}
                </p>
              )}
              <button className="gf-btn gf-btn-primary gf-btn-lg gf-btn-full gf-btn-wrap" type="submit" disabled={curPending}>
                {curPending ? 'Joining…' : `Join ${gymName}`} <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
              </button>
            </form>
          ) : (
            <form {...newKeep} action={newAction} aria-busy={newPending}>
              <input type="hidden" name="slug" value={slug} />
              {joinClass && <input type="hidden" name="class_id" value={joinClass.id} />}
              <div className="field gf-form-group">
                <label className="gf-form-label" htmlFor="join-full-name">Your name</label>
                <div className="gf-input-group">
                  <User className="gf-input-icon" strokeWidth={1.75} />
                  <input className="gf-input" id="join-full-name" name="full_name" placeholder="Tunde Adeyemi" autoComplete="name" maxLength={120} required />
                </div>
              </div>
              <div className="field gf-form-group">
                <label className="gf-form-label" htmlFor="join-phone">Phone number</label>
                <div className="gf-input-group">
                  <Phone className="gf-input-icon" strokeWidth={1.75} />
                  <input className="gf-input" id="join-phone" type="tel" name="phone" placeholder="080 1234 5678" inputMode="tel" autoComplete="tel" required />
                </div>
              </div>
              <div className="field gf-form-group">
                <label className="gf-form-label" htmlFor="join-email">Email</label>
                <div className="gf-input-group">
                  <Mail className="gf-input-icon" strokeWidth={1.75} />
                  <input className="gf-input" id="join-email" type="email" name="email" placeholder="you@example.com" autoComplete="email" required />
                </div>
              </div>
              <div className="field gf-form-group">
                <label className="gf-form-label" htmlFor="join-password">Password</label>
                <div className="gf-input-group">
                  <Lock className="gf-input-icon" strokeWidth={1.75} />
                  <PasswordInput className="gf-input" id="join-password" name="password" placeholder="••••••••" autoComplete="new-password" required minLength={8} />
                </div>
              </div>
              {newState.error && (
                <p role="alert" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-danger)', fontSize: '0.84rem', margin: '0 0 14px' }}>
                  <AlertCircle size={15} strokeWidth={2} style={{ flexShrink: 0 }} /> {newState.error}
                </p>
              )}
              <button className="gf-btn gf-btn-primary gf-btn-lg gf-btn-full" type="submit" disabled={newPending}>
                {newPending ? 'Creating your account…' : 'Create account & join'} <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
              </button>
            </form>
          )}

          <p className="foot-note" style={{ marginTop: 16 }}>
            {currentEmail
              ? <Link href="/launch">Not now — take me to my dashboard</Link>
              : <>Already have an account? <Link href="/login">Sign in</Link>, then open this link again.</>}
          </p>
        </div>
      </main>
    </div>
  );
}
