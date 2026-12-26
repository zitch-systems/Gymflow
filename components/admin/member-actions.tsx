'use client';

import { useState } from 'react';
import { ScanLine, LogOut, CreditCard, RefreshCw, UserX, UserCheck, Check, AlertCircle } from 'lucide-react';
import { manualCheckIn, manualCheckOut, recordPayment, renewMembership, setMemberActive, type ActionState } from '@/lib/actions/admin-member';
import { fmtNaira } from '@/lib/format';
import { offersTrainer, planTotalPrice, trainerAddonPrice, type PlanAddon } from '@/lib/plan-addon';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useNewest, useServerAction } from '@/lib/use-server-action';

const INIT: ActionState = { ok: false, error: null };
type Plan = PlanAddon & { id: string; name: string; price: number };

/** Money taken at the desk. A renewal always buys a plan; any other payment can. */
function PaymentForm({ renewal, memberId, operationId, plans, plan: firstPlan, keep, action, pending }: {
  renewal: boolean; memberId: string; operationId: string; plans: Plan[]; plan: string;
  keep: ReturnType<typeof useKeepFormValues>; action: (formData: FormData) => void; pending: boolean;
}) {
  const [planId, setPlanId] = useState(firstPlan);
  const [extend, setExtend] = useState(renewal);
  const [withTrainer, setWithTrainer] = useState(false);
  const plan = extend ? plans.find((p) => p.id === planId) : undefined;
  const extra = trainerAddonPrice(plan);
  const total = plan ? fmtNaira(planTotalPrice(plan, withTrainer)) : 'the full plan price';

  return (
    <form {...keep} action={action} className="act-form" aria-busy={pending}>
      <input type="hidden" name="memberId" value={memberId} />
      <input type="hidden" name="operationId" value={operationId} />
      <div className="af-grid">
        {!renewal && <label>Amount (₦)<input name="amount" type="number" min="1" step="1" className="gf-input" placeholder="15000" required /></label>}
        <label>{renewal ? 'Plan' : 'Plan (optional)'}
          <select name="planId" className="gf-input" required={extend} value={planId} onChange={(e) => setPlanId(e.target.value)}>
            {!renewal && <option value="">— none —</option>}
            {plans.map((p) => <option key={p.id} value={p.id}>{p.name} — {fmtNaira(p.price)}</option>)}
          </select>
        </label>
        <label>Method
          <select name="method" className="gf-input" defaultValue="cash">
            <option value="cash">Cash</option><option value="card">Card</option><option value="bank_transfer">Bank transfer</option><option value="crypto">Crypto</option>
          </select>
        </label>
        <label>Receipt number or bank reference<input name="receiptReference" maxLength={120} className="gf-input" required /></label>
        <label>Reason<input name="reason" minLength={3} maxLength={500} className="gf-input" defaultValue={renewal ? 'Membership renewal' : 'Membership payment'} required /></label>
      </div>
      {!renewal && (
        <label className="af-check"><input type="checkbox" name="extend" checked={extend} onChange={(e) => setExtend(e.target.checked)} /> Also extend membership by the plan duration</label>
      )}
      {offersTrainer(plan) && (
        <label className="af-check">
          <input type="checkbox" name="withTrainer" checked={withTrainer} onChange={(e) => setWithTrainer(e.target.checked)} />
          With a private trainer ({extra > 0 ? `+${fmtNaira(extra)}` : 'included in the price'})
        </label>
      )}
      <p>{renewal
        ? <>Confirm only after receiving <b>{total}</b>. The payment and membership will be saved together.</>
        : <>Use the original receipt for retries or when another staff member records this payment. To extend, the amount must be <b>{total}</b>.</>}</p>
      <button className="gf-btn gf-btn-primary gf-btn-sm" disabled={pending}>
        {renewal ? (pending ? 'Renewing…' : 'Record payment and renew') : (pending ? 'Saving…' : 'Save payment')}
      </button>
    </form>
  );
}

/** `plans` are the ones the gym sells now; `currentPlan` is the member's own, if it is one of them. */
export function MemberActions({ memberId, plans, currentPlan, isActive, checkedIn = false }: {
  memberId: string; plans: Plan[]; currentPlan: string | null; isActive: boolean; checkedIn?: boolean;
}) {
  const [panel, setPanel] = useState<null | 'pay' | 'renew'>(null);
  const [payOperation, setPayOperation] = useState('');
  const [renewOperation, setRenewOperation] = useState('');
  // Check-in / check-out toggles with the member's live state (open visit today).
  const [ci, ciAction, ciPending] = useServerAction(checkedIn ? manualCheckOut : manualCheckIn, INIT);
  const [pay, payAction, payPending] = useServerAction(recordPayment, INIT);
  const [ren, renAction, renPending] = useServerAction(renewMembership, INIT);
  const [st, stAction, stPending] = useServerAction(setMemberActive, INIT);

  // An unconfirmed save asks for a retry with the same receipt number, so the
  // number has to still be in the box.
  const payKeep = useKeepFormValues(pay);
  const renKeep = useKeepFormValues(ren);

  const fb = useNewest(ci, pay, ren, st);
  // A saved payment closes its form. Left open it kept the same save number, so
  // the next payment typed into it was refused as a receipt already used.
  const [seen, setSeen] = useState([pay, ren]);
  if (pay !== seen[0] || ren !== seen[1]) {
    setSeen([pay, ren]);
    if ((pay !== seen[0] && pay.ok) || (ren !== seen[1] && ren.ok)) setPanel(null);
  }
  function openPaymentPanel(next: 'pay' | 'renew') {
    if (payPending || renPending) return;
    if (panel === next) { setPanel(null); return; }
    if (next === 'pay' && (!payOperation || pay.ok)) setPayOperation(crypto.randomUUID());
    if (next === 'renew' && (!renewOperation || ren.ok)) setRenewOperation(crypto.randomUUID());
    setPanel(next);
  }

  return (
    <div className="panel actions-panel">
      <div className="panel-h"><h2>Quick actions</h2></div>
      <div className="act-bar">
        <form action={ciAction}>
          <input type="hidden" name="memberId" value={memberId} />
          <button className="gf-btn gf-btn-secondary gf-btn-sm" disabled={ciPending}>
            {checkedIn ? <LogOut strokeWidth={1.9} size={15} /> : <ScanLine strokeWidth={1.9} size={15} />}
            {ciPending ? (checkedIn ? ' Checking out…' : ' Checking in…') : (checkedIn ? ' Check out' : ' Check in')}
          </button>
        </form>
        <button type="button" disabled={payPending || renPending} className={`gf-btn gf-btn-secondary gf-btn-sm${panel === 'pay' ? ' on' : ''}`} onClick={() => openPaymentPanel('pay')}><CreditCard strokeWidth={1.9} size={15} /> Record payment</button>
        {plans.length > 0 && <button type="button" disabled={payPending || renPending} className={`gf-btn gf-btn-secondary gf-btn-sm${panel === 'renew' ? ' on' : ''}`} onClick={() => openPaymentPanel('renew')}><RefreshCw strokeWidth={1.9} size={15} /> Renew</button>}
        <form action={stAction}>
          <input type="hidden" name="memberId" value={memberId} />
          <input type="hidden" name="active" value={isActive ? 'false' : 'true'} />
          <button className={`gf-btn gf-btn-sm ${isActive ? 'gf-btn-secondary' : 'gf-btn-primary'}`} disabled={stPending}>
            {isActive ? <><UserX strokeWidth={1.9} size={15} /> Suspend</> : <><UserCheck strokeWidth={1.9} size={15} /> Reactivate</>}
          </button>
        </form>
      </div>

      {panel === 'pay' && (
        <PaymentForm key={payOperation} renewal={false} memberId={memberId} operationId={payOperation} plans={plans} plan=""
          keep={payKeep} action={payAction} pending={payPending} />
      )}
      {panel === 'renew' && (
        <PaymentForm key={renewOperation} renewal memberId={memberId} operationId={renewOperation} plans={plans} plan={currentPlan ?? plans[0]?.id ?? ''}
          keep={renKeep} action={renAction} pending={renPending} />
      )}

      {(fb.error || fb.message) && (
        <p className={`act-fb ${fb.error ? 'err' : 'ok'}`} role={fb.error ? 'alert' : 'status'}>
          {fb.error ? <AlertCircle size={15} strokeWidth={2} /> : <Check size={15} strokeWidth={2.5} />} {fb.error ?? fb.message}
        </p>
      )}
    </div>
  );
}
