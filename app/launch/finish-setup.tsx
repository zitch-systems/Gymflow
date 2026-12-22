'use client';

import Link from 'next/link';
import type { Route } from 'next';
import { Building2, ArrowRight, AlertCircle } from 'lucide-react';
import { completeSetup, type AuthState } from '@/lib/auth/actions';
import { LogoMark } from '@/components/ui/logo';
import { GYM_NAME_MAX } from '@/lib/tenant';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';
import { SignOutForm } from '@/components/ui/sign-out-form';

const initial: AuthState = { error: null };

/** Why this account has nowhere to go, when naming a gym isn't the answer. */
export type LaunchNotice = { title: string; body: string; href: string; action: string };

// Shown by /launch when a signed-in account has no gym to open: a signup whose
// provisioning failed gets one field → completeSetup → /launch → /admin. With a
// notice, that explanation leads and the form is folded away underneath.
export function FinishSetup({ email, defaultGymName, notice }: { email: string | null; defaultGymName?: string; notice?: LaunchNotice }) {
  const [state, action, pending] = useServerAction(completeSetup, initial);
  const keep = useKeepFormValues(state);

  const form = (
    <form {...keep} action={action} aria-busy={pending}>
      <div className="field gf-form-group">
        <label className="gf-form-label" htmlFor="setup-gym">Gym name</label>
        <div className="gf-input-group">
          <Building2 className="gf-input-icon" strokeWidth={1.75} />
          <input id="setup-gym" className="gf-input" name="gym" placeholder="e.g. Powerhouse Fitness" defaultValue={defaultGymName ?? ''} maxLength={GYM_NAME_MAX} required autoFocus={!notice}
            aria-invalid={state.error ? true : undefined} aria-describedby={state.error ? 'setup-gym-error' : undefined} />
        </div>
      </div>
      {state.error && (
        <p id="setup-gym-error" role="alert" style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--gf-danger)', fontSize: '0.84rem', margin: '0 0 14px' }}>
          <AlertCircle size={15} strokeWidth={2} style={{ flexShrink: 0 }} /> {state.error}
        </p>
      )}
      <button className={`gf-btn ${notice ? 'gf-btn-secondary' : 'gf-btn-primary'} gf-btn-lg gf-btn-full`} type="submit" disabled={pending}>
        {pending ? 'Setting up…' : 'Create my workspace'} <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
      </button>
    </form>
  );

  return (
    <div className="auth-shell" style={{ gridTemplateColumns: '1fr' }}>
      <main id="main-content" className="formside">
        <div className="formcard">
          <span className="brand" style={{ display: 'inline-flex' }}>
            <LogoMark size={30} className="mark-sm" />
            <span className="brand-tx">Gym<em>Flow</em></span>
          </span>
          <h1>{notice ? notice.title : 'One last step'}</h1>
          <p className="lede">{notice ? notice.body : <>Your account is ready — name your gym and we&apos;ll set up your workspace.</>}</p>

          {notice ? (
            <>
              <Link className="gf-btn gf-btn-primary gf-btn-lg gf-btn-full" href={notice.href as Route} prefetch={false}>
                {notice.action} <ArrowRight strokeWidth={2} style={{ width: 17, height: 17 }} />
              </Link>
              <details style={{ marginTop: 22 }}>
                <summary style={{ cursor: 'pointer', fontSize: '0.88rem', color: 'var(--gf-text-secondary)', padding: '6px 0' }}>Setting up a gym of your own?</summary>
                <div style={{ paddingTop: 12 }}>{form}</div>
              </details>
            </>
          ) : form}

          {/* The way out for someone signed in on the wrong account: this page
              had none, and every other page sends them straight back here. */}
          <SignOutForm className="foot-note">
            {email && <>Signed in as {email}. </>}
            <button type="submit" className="linkish">Sign out</button>
          </SignOutForm>
        </div>
      </main>
    </div>
  );
}
