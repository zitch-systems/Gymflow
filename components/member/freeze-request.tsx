'use client';

import { useState } from 'react';
import { AlertCircle, CalendarClock, Check, Pause, Clock, PauseCircle } from 'lucide-react';
import { requestFreeze, type ActionState } from '@/lib/actions/freeze';
import { fmtDate, watDateISO } from '@/lib/format';
import { bookedFreeze } from '@/lib/membership-display';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const INIT: ActionState = { ok: false, error: null };

// WAT calendar day, not UTC: between midnight and 01:00 Lagos time the UTC
// date is still yesterday, which pre-filled and min-bounded the pickers a day early.
const iso = (d: Date) => watDateISO(d);

type Sub = { status: string | null; end_date: string | null; pause_start: string | null; pause_end: string | null };

// Member-side freeze row for /dashboard/profile: where their freeze stands, why
// they can't ask for one, or the form to ask. `unavailable` comes from the rule
// the request itself goes by (lib/member-freeze-core.ts), so the form is never
// offered to someone it would refuse. A gym that doesn't offer freezes shows
// nothing, except to a member whose freeze is already under way.
export function FreezeRequest({ sub, offered, unavailable }: { sub: Sub | null; offered: boolean; unavailable: string | null }) {
  const [state, action, pending] = useServerAction(requestFreeze, INIT);
  const [open, setOpen] = useState(false);
  const keep = useKeepFormValues(state);

  if (!sub) return null;

  const today = watDateISO();
  const dates = sub.pause_start && sub.pause_end ? `${fmtDate(sub.pause_start)} to ${fmtDate(sub.pause_end)}. ` : '';
  const running = (sub.end_date ?? '') >= today;
  const standing = sub.status === 'paused'
    ? { tone: 'info', Icon: PauseCircle, title: 'Membership frozen', text: `${dates}Contact the gym to come back sooner.` }
    : running && sub.status === 'pause_requested'
      ? { tone: 'warning', Icon: Clock, title: 'Freeze requested', text: `${dates}You can train as usual while staff decide.` }
      : running && bookedFreeze(sub)
        ? { tone: 'info', Icon: CalendarClock, title: 'Freeze booked', text: `${dates}You can train as usual until it starts. Contact the gym to change it.` }
        : unavailable && offered
          ? { tone: 'warning', Icon: AlertCircle, title: 'Freeze unavailable', text: unavailable }
          : null;
  if (standing) {
    return (
      <div className="row" aria-live="polite">
        <span className="ic" style={{ background: `var(--gf-${standing.tone}-soft)`, color: `var(--gf-${standing.tone})` }}><standing.Icon strokeWidth={1.9} /></span>
        <div className="m"><strong>{standing.title}</strong><small>{standing.text}</small></div>
      </div>
    );
  }
  if (unavailable) return null;

  const defaultStart = today;
  const defaultEnd = iso(new Date(Date.now() + 30 * 86_400_000));
  const maxStart = sub.end_date ?? '';

  return (
    <>
      <button
        type="button"
        className="row"
        onClick={() => setOpen((o) => !o)}
        style={{ background: 'none', border: 'none', width: '100%', cursor: 'pointer', textAlign: 'left' }}
        aria-expanded={open}
      >
        <span className="ic"><Pause strokeWidth={1.9} /></span>
        <div className="m"><strong>Freeze membership</strong><small>Ask the gym to pause it while you&rsquo;re away</small></div>
      </button>
      {open && (
        <form {...keep} action={action} aria-busy={pending} style={{ padding: '0 16px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* A date picker can't get narrower than about 175px, so on a phone the two go one under the other. */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))', gap: 10 }}>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--gf-muted)' }}>
              Freeze from
              <input name="pauseStart" type="date" defaultValue={defaultStart} min={today} max={maxStart || undefined} required className="gf-input" style={{ marginTop: 4 }} />
            </label>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--gf-muted)' }}>
              Resume on
              <input name="pauseEnd" type="date" defaultValue={defaultEnd} min={iso(new Date(Date.now() + 86_400_000))} required className="gf-input" style={{ marginTop: 4 }} />
            </label>
          </div>
          <label style={{ display: 'block', fontSize: 12, color: 'var(--gf-muted)' }}>
            Reason (optional)
            <input
              name="reason"
              type="text"
              maxLength={500}
              placeholder="Travel, injury, etc."
              className="gf-input"
              style={{ marginTop: 4 }}
            />
          </label>
          <button className="gf-btn gf-btn-primary gf-btn-sm" disabled={pending} style={{ alignSelf: 'flex-start' }}>
            {pending ? 'Requesting…' : 'Request freeze'}
          </button>
          {(state.error || state.message) && (
            <p className={`act-fb ${state.error ? 'err' : 'ok'}`} role={state.error ? 'alert' : 'status'}>
              {state.error ? <AlertCircle size={15} strokeWidth={2} /> : <Check size={15} strokeWidth={2.5} />} {state.error ?? state.message}
            </p>
          )}
        </form>
      )}
    </>
  );
}
