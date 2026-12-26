'use client';

import { UserRoundCheck, Check, AlertCircle } from 'lucide-react';
import { assignTrainer, type ActionState } from '@/lib/actions/admin-member';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';
import { fmtDate, watDateISO } from '@/lib/format';
import type { TrainerOption, TrainerTime } from '@/lib/trainer-time';

const INIT: ActionState = { ok: false, error: null };

// Match a member who bought the private-trainer add-on with one of the gym's
// instructors. Rendered on the member detail page only while they have paid
// trainer time left — an assign control on anyone else is an invitation to give
// away coaching nobody was charged for.
//
// The blank option un-assigns, which matters more than it looks: a coach
// leaving, or a wrong match, otherwise leaves the member paired to someone who
// isn't training them while the page insists they're handled.
export function TrainerAssign({ memberId, time, trainers }: { memberId: string; time: TrainerTime; trainers: TrainerOption[] }) {
  const [state, action, pending] = useServerAction(assignTrainer, INIT);
  const keep = useKeepFormValues(state);
  const current = time.trainer;
  const paid = time.from > watDateISO() ? `from ${fmtDate(time.from)} to ${fmtDate(time.until)}` : `until ${fmtDate(time.until)}`;
  const stopsEarly = current?.until && current.until < time.until ? current.until : null;

  return (
    <div className="panel actions-panel">
      <div className="panel-h"><h2>Private trainer</h2></div>
      <p style={{ margin: '0 0 12px', color: 'var(--gf-muted)' }}>
        This member has paid for a private trainer {paid}.{' '}
        {!current
          ? <><strong>Nobody trains them yet.</strong>{trainers.length > 0 && ' Choose someone and we’ll email them both.'}</>
          : stopsEarly
          ? <>They train with <strong>{current.name ?? 'a trainer'}</strong>, but only until {fmtDate(stopsEarly)}. Save the trainer again to cover the rest.</>
          : <>They train with <strong>{current.name ?? 'a trainer'}</strong>.</>}
      </p>
      {trainers.length === 0 ? (
        <p className="act-fb err"><AlertCircle size={15} strokeWidth={2} /> Your gym has no active instructors to choose from. An owner or manager can add one under Staff.</p>
      ) : (
        <form {...keep} action={action} aria-busy={pending} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input type="hidden" name="memberId" value={memberId} />
          <label className="gf-form-label" htmlFor="assign-trainer-select" style={{ width: '100%' }}>Trainer</label>
          {/* A saved form goes back to its first values. Without the key the
              list said "No trainer assigned" right after someone was, and
              saving again took them off. */}
          <select
            className="gf-select" id="assign-trainer-select" name="instructorId"
            key={current?.id ?? ''} defaultValue={current?.id ?? ''} style={{ maxWidth: 240 }}
          >
            <option value="">— No trainer assigned —</option>
            {trainers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button className="gf-btn gf-btn-secondary gf-btn-sm" disabled={pending}>
            <UserRoundCheck strokeWidth={1.9} size={15} /> {pending ? 'Saving…' : 'Save trainer'}
          </button>
        </form>
      )}
      {(state.error || state.message) && (
        <p className={`act-fb ${state.error ? 'err' : 'ok'}`} role={state.error ? 'alert' : 'status'} style={{ marginTop: 10 }}>
          {state.error ? <AlertCircle size={15} strokeWidth={2} /> : <Check size={15} strokeWidth={2.5} />} {state.error ?? state.message}
        </p>
      )}
    </div>
  );
}
