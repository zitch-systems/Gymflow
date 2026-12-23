'use client';

import { AlertCircle, Check, Pause, Play, ThumbsDown, Snowflake, X } from 'lucide-react';
import { approveFreeze, cancelFreeze, denyFreeze, resumeFreeze, freezeMembership, type ActionState } from '@/lib/actions/freeze';
import { watDateISO } from '@/lib/format';
import { bookedFreeze } from '@/lib/membership-display';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const INIT: ActionState = { ok: false, error: null };

type FreezeState = {
  id: string;
  status: string;
  end_date: string | null;
  paused_at: string | null;
  pause_reason: string | null;
  pause_start: string | null;
  pause_end: string | null;
};

// WAT calendar day, not UTC: between midnight and 01:00 Lagos time the UTC
// date is still yesterday, which pre-filled and min-bounded the pickers a day early.
const iso = (d: Date) => watDateISO(d);
const fmtDate = (s: string | null) =>
  s ? new Date(s + (s.length === 10 ? 'T00:00:00Z' : '')).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : null;

// From/to date pickers shared by the "freeze" and "approve" forms. `from`
// defaults to today, `to` to 30 days out. When approving a pending request the
// member's requested window is passed in and pre-fills the inputs so staff can
// confirm-or-tweak instead of re-entering. `last` is the membership's end date:
// a freeze can't start after it.
function DateWindow({ start, end, last }: { start?: string | null; end?: string | null; last: string | null }) {
  const today = new Date();
  const in30 = new Date(today.getTime() + 30 * 86_400_000);
  const startValue = start && start >= iso(today) ? start : iso(today);
  const endValue = end && end > startValue ? end : iso(in30);
  return (
    <div className="frow" style={{ marginBottom: 10 }}>
      <div className="gf-form-group">
        <label className="gf-form-label" htmlFor="freeze-pauseStart" style={{ fontSize: 12 }}>Freeze from</label>
        <input id="freeze-pauseStart" className="gf-input" type="date" name="pauseStart" defaultValue={startValue} min={iso(today)} max={last ?? undefined} required />
      </div>
      <div className="gf-form-group">
        <label className="gf-form-label" htmlFor="freeze-pauseEnd" style={{ fontSize: 12 }}>Resume on</label>
        <input id="freeze-pauseEnd" className="gf-input" type="date" name="pauseEnd" defaultValue={endValue} min={iso(new Date(today.getTime() + 86_400_000))} required />
      </div>
    </div>
  );
}

// Freeze management for the admin member detail page. Renders one of five
// distinct states so staff always know the next possible move:
//   • active           — freeze form (from/to window + optional reason)
//   • booked           — agreed, starts later: the window + cancel
//   • pause_requested  — approve (with window) / deny
//   • paused           — frozen window + resume
//   • other/none       — nothing
export function FreezeActions({ sub }: { sub: FreezeState | null }) {
  const [freeze, freezeAction, freezePending] = useServerAction(freezeMembership, INIT);
  const [approve, approveAction, approvePending] = useServerAction(approveFreeze, INIT);
  const [deny, denyAction, denyPending] = useServerAction(denyFreeze, INIT);
  const [resume, resumeAction, resumePending] = useServerAction(resumeFreeze, INIT);
  const [cancel, cancelAction, cancelPending] = useServerAction(cancelFreeze, INIT);

  const freezeKeep = useKeepFormValues(freeze);
  const approveKeep = useKeepFormValues(approve);
  const denyKeep = useKeepFormValues(deny);

  const booked = bookedFreeze(sub);
  if (!sub || (!booked && sub.status !== 'active' && sub.status !== 'pause_requested' && sub.status !== 'paused')) return null;

  const states = [freeze, approve, deny, resume, cancel];
  const fb = states.find((s) => s.error) ?? states.find((s) => s.message);
  const pausedWindow = sub.pause_start && sub.pause_end ? `${fmtDate(sub.pause_start)} → ${fmtDate(sub.pause_end)}` : null;
  const pausedSince = fmtDate(sub.paused_at);

  return (
    <div className="panel actions-panel">
      <div className="panel-h"><h2>Membership freeze</h2></div>

      {booked && (
        <>
          <p style={{ margin: '0 0 12px', color: 'var(--gf-muted)' }}>
            Freeze booked <strong>{fmtDate(booked.start)} → {fmtDate(booked.end)}</strong>. It starts by itself, and they can train as usual until then.
          </p>
          <form action={cancelAction}>
            <input type="hidden" name="subId" value={sub.id} />
            <button className="gf-btn gf-btn-secondary gf-btn-sm" disabled={cancelPending}>
              <X strokeWidth={1.9} size={15} /> {cancelPending ? 'Cancelling…' : 'Cancel this freeze'}
            </button>
          </form>
        </>
      )}

      {!booked && sub.status === 'active' && (
        <form {...freezeKeep} action={freezeAction}>
          <input type="hidden" name="subId" value={sub.id} />
          <p style={{ margin: '0 0 12px', color: 'var(--gf-muted)' }}>
            Pause this membership for a set period. The frozen days are added to the end date when it’s over. With a later start date, they can train as usual until it starts.
          </p>
          <DateWindow last={sub.end_date} />
          <div className="gf-form-group" style={{ marginBottom: 12 }}>
            <label className="gf-form-label" htmlFor="freeze-reason" style={{ fontSize: 12 }}>Reason (optional)</label>
            <input id="freeze-reason" className="gf-input" name="reason" type="text" maxLength={500} placeholder="Travel, injury, etc." />
          </div>
          <button className="gf-btn gf-btn-primary gf-btn-sm" disabled={freezePending}>
            <Snowflake strokeWidth={1.9} size={15} /> {freezePending ? 'Freezing…' : 'Freeze membership'}
          </button>
        </form>
      )}

      {sub.status === 'pause_requested' && (
        <>
          <p style={{ margin: '0 0 12px', color: 'var(--gf-muted)' }}>
            Member has requested a freeze{sub.pause_reason ? <>: <em>&ldquo;{sub.pause_reason}&rdquo;</em></> : '.'}
            {sub.pause_start && sub.pause_end ? <> They asked for <strong>{fmtDate(sub.pause_start)} → {fmtDate(sub.pause_end)}</strong>.</> : null}
            {' '}They can train as usual until you decide. Confirm or adjust the window to approve.
          </p>
          <form {...approveKeep} action={approveAction} style={{ marginBottom: 10 }}>
            <input type="hidden" name="subId" value={sub.id} />
            <DateWindow start={sub.pause_start} end={sub.pause_end} last={sub.end_date} />
            <button className="gf-btn gf-btn-primary gf-btn-sm" disabled={approvePending}>
              <Pause strokeWidth={1.9} size={15} /> {approvePending ? 'Approving…' : 'Approve freeze'}
            </button>
          </form>
          <form {...denyKeep} action={denyAction}>
            <input type="hidden" name="subId" value={sub.id} />
            <button className="gf-btn gf-btn-secondary gf-btn-sm" disabled={denyPending}>
              <ThumbsDown strokeWidth={1.9} size={15} /> {denyPending ? 'Denying…' : 'Deny request'}
            </button>
          </form>
        </>
      )}

      {sub.status === 'paused' && (
        <>
          <p style={{ margin: '0 0 12px', color: 'var(--gf-muted)' }}>
            {pausedWindow
              ? <>Frozen <strong>{pausedWindow}</strong>. It ends by itself on the last date. </>
              : <>Frozen since {pausedSince ?? 'recently'}. </>}
            Resuming now adds the days frozen so far to the membership end date.
          </p>
          <form action={resumeAction}>
            <input type="hidden" name="subId" value={sub.id} />
            <button className="gf-btn gf-btn-primary gf-btn-sm" disabled={resumePending}>
              <Play strokeWidth={1.9} size={15} /> {resumePending ? 'Resuming…' : 'Resume membership'}
            </button>
          </form>
        </>
      )}

      {fb && (fb.error || fb.message) && (
        <p className={`act-fb ${fb.error ? 'err' : 'ok'}`} style={{ marginTop: 10 }}>
          {fb.error ? <AlertCircle size={15} strokeWidth={2} /> : <Check size={15} strokeWidth={2.5} />} {fb.error ?? fb.message}
        </p>
      )}
    </div>
  );
}
