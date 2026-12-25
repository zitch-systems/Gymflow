'use client';

import { useState } from 'react';
import { Check, AlertCircle, Trash2, Plus, Star } from 'lucide-react';
import {
  addPayoutAccount, setActivePayoutAccount, removePayoutAccount, type PayoutState,
} from '@/lib/actions/payout-accounts';
import { verifyBankAccount } from '@/lib/actions/gym';
import type { Bank } from '@/lib/paystack';
import { HeldSelect } from '@/components/saved-fields';
import { PasswordInput } from '@/components/ui/password-input';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { callAction, useNewest, useServerAction } from '@/lib/use-server-action';

const INIT: PayoutState = { ok: false, error: null };
const MAX_ACCOUNTS = 4;

export type PayoutAccount = {
  id: string; bank_name: string; bank_code: string; account_number: string;
  account_name: string; verified: boolean; is_active: boolean;
};

/** `commission_label` is the gym's arrangement already phrased — "5%" or
 *  "₦500 flat" — because a percentage alone misdescribes a flat deal. Empty
 *  when the gym is charged nothing. */
type PayoutMeta = { payouts_connected: boolean; commission_label: string };

// Manage up to four payout accounts and choose which one is active. The active
// account is where member dues settle; switching between a gym's own saved
// accounts is instant and self-service — no platform approval.
export function PayoutAccounts({ accounts, meta, banks }: { accounts: PayoutAccount[]; meta: PayoutMeta; banks: Bank[] }) {
  const hasBankList = banks.length > 0;
  const atMax = accounts.length >= MAX_ACCOUNTS;
  // Who takes over when the active account is removed: the newest other one the
  // bank has confirmed, as removePayoutAccount picks it. The list comes oldest
  // first after the active one.
  const successor = accounts.filter((a) => !a.is_active && (a.verified || !hasBankList)).at(-1) ?? null;

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div className="panel">
        <div className="panel-title">Payout accounts</div>
        <div className="panel-desc">
          Where your members’ online payments go. Save up to {MAX_ACCOUNTS} bank accounts and choose which one is active. Paystack usually pays into it the next working day.
          {meta.commission_label ? ` Platform fee: ${meta.commission_label}.` : ''}
        </div>
        <div style={{ marginTop: 12 }}>
          <span className={`gf-badge ${meta.payouts_connected ? 'gf-badge-success' : 'gf-badge-neutral'}`}><span className="gf-dot" />{meta.payouts_connected ? 'Payouts connected' : 'Not connected'}</span>
        </div>

        {accounts.length > 0 ? (
          <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
            {accounts.map((a) => <AccountRow key={a.id} account={a} successor={successor} />)}
          </div>
        ) : (
          <div className="panel-desc" style={{ marginTop: 16 }}>No payout account yet — add your bank below to start receiving member payments.</div>
        )}
      </div>

      {atMax ? (
        <div className="panel-desc" style={{ color: 'var(--gf-text-muted)' }}>
          You&rsquo;ve saved the maximum of {MAX_ACCOUNTS} accounts. Remove one to add another.
        </div>
      ) : (
        <AddAccountForm banks={banks} hasBankList={hasBankList} />
      )}
    </div>
  );
}

// Both mutations below redirect where real money goes (or delete a saved
// destination outright), so neither fires on a single click — arming one
// reveals a password field; only submitting that confirms it. The server
// actions re-check the password themselves; this is just so a stray click
// can't fire either action.
function AccountRow({ account, successor }: { account: PayoutAccount; successor: PayoutAccount | null }) {
  const [activeState, activeAction, activePending] = useServerAction(setActivePayoutAccount, INIT);
  const [removeState, removeAction, removePending] = useServerAction(removePayoutAccount, INIT);
  const answer = useNewest(activeState, removeState);
  const [armed, setArmed] = useState<'active' | 'remove' | null>(null);
  const [pw, setPw] = useState('');
  const last4 = account.account_number.slice(-4);

  function arm(which: 'active' | 'remove') { setArmed(which); setPw(''); }
  function disarm() { setArmed(null); setPw(''); }

  // What confirming will do to the money, said before the password goes in.
  const consequence = armed === 'active'
    ? 'Your members’ online payments will go to this account.'
    : armed === 'remove' && account.is_active
      ? successor
        ? `Your members’ online payments will go to ${successor.bank_name} ••••${successor.account_number.slice(-4)} instead.`
        : 'No other account can take over, so GymFlow will hold your members’ online payments until you make one active.'
      : null;

  return (
    <div
      className="panel"
      style={{
        display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
        padding: '12px 14px', margin: 0,
        borderColor: account.is_active ? 'var(--gf-brand)' : undefined,
        background: account.is_active ? 'var(--gf-brand-soft, rgba(99,102,241,0.06))' : undefined,
      }}
    >
      <div style={{ flex: '1 1 200px', minWidth: 0 }}>
        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {account.bank_name}
          {account.is_active && (
            <span className="gf-badge gf-badge-success" style={{ fontSize: '0.72rem' }}><Star size={11} strokeWidth={2.4} /> Active</span>
          )}
          {account.verified && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--gf-success)', fontSize: '0.74rem', fontWeight: 600 }}>
              <Check size={12} strokeWidth={2.6} /> Verified
            </span>
          )}
        </div>
        <div style={{ fontSize: '0.84rem', color: 'var(--gf-text-muted)' }}>
          {account.account_name} · ••••{last4}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {account.is_active ? (
          <span style={{ fontSize: '0.8rem', color: 'var(--gf-text-muted)', fontWeight: 600 }}>Receiving payouts</span>
        ) : armed === 'active' ? (
          <form action={activeAction} onSubmit={disarm} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="hidden" name="account_id" value={account.id} />
            <PasswordInput
              name="password" className="gf-input" placeholder="Your password" aria-label="Your password" autoFocus required
              value={pw} onChange={(e) => setPw(e.target.value)}
              style={{ width: 140, padding: '6px 10px', fontSize: '0.82rem' }}
            />
            <button type="submit" className="gf-btn gf-btn-primary gf-btn-sm" disabled={activePending}>{activePending ? 'Confirming…' : 'Confirm'}</button>
            <button type="button" className="gf-btn gf-btn-ghost gf-btn-sm" onClick={disarm}>Cancel</button>
          </form>
        ) : (
          <button type="button" className="gf-btn gf-btn-secondary gf-btn-sm" onClick={() => arm('active')}>
            Make active
          </button>
        )}

        {armed === 'remove' ? (
          <form action={removeAction} onSubmit={disarm} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="hidden" name="account_id" value={account.id} />
            <PasswordInput
              name="password" className="gf-input" placeholder="Your password" aria-label="Your password" autoFocus required
              value={pw} onChange={(e) => setPw(e.target.value)}
              style={{ width: 140, padding: '6px 10px', fontSize: '0.82rem' }}
            />
            <button type="submit" className="gf-btn gf-btn-ghost gf-btn-sm" disabled={removePending} title="Confirm remove" aria-label="Confirm remove" style={{ color: 'var(--gf-danger)' }}>
              <Trash2 size={15} strokeWidth={2} />
            </button>
            <button type="button" className="gf-btn gf-btn-ghost gf-btn-sm" onClick={disarm}>Cancel</button>
          </form>
        ) : (
          <button type="button" className="gf-btn gf-btn-ghost gf-btn-sm" onClick={() => arm('remove')} title="Remove account" aria-label="Remove account" style={{ color: 'var(--gf-danger)' }}>
            <Trash2 size={15} strokeWidth={2} />
          </button>
        )}
      </div>
      {consequence && (
        <div role="status" style={{ flexBasis: '100%', color: 'var(--gf-text-muted)', fontSize: '0.8rem' }}>{consequence}</div>
      )}
      {answer.error && (
        <div role="alert" style={{ flexBasis: '100%', color: 'var(--gf-danger)', fontSize: '0.8rem', fontWeight: 600 }}>
          {answer.error}
        </div>
      )}
    </div>
  );
}

function AddAccountForm({ banks, hasBankList }: { banks: Bank[]; hasBankList: boolean }) {
  const [addState, addAction, addPending] = useServerAction(addPayoutAccount, INIT);
  const addKeep = useKeepFormValues(addState);

  const [bankName, setBankName] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountName, setAccountName] = useState('');
  const [verified, setVerified] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  // Saved: the account is in the list above, so the form is ready for another.
  const [answered, setAnswered] = useState(addState);
  if (answered !== addState) {
    setAnswered(addState);
    if (addState.ok) {
      setBankName(''); setBankCode(''); setAccountNumber(''); setAccountName(''); setVerified(false); setVerifyError(null);
    }
  }

  // Pick by the bank's Paystack code so a valid bank_code is always submitted.
  function pickBankByCode(code: string) {
    setBankCode(code);
    setBankName(banks.find((b) => b.code === code)?.name ?? '');
    setVerified(false); setAccountName(''); setVerifyError(null);
  }
  function onAccountNumber(v: string) {
    setAccountNumber(v.replace(/\D/g, '').slice(0, 10));
    setVerified(false); setAccountName(''); setVerifyError(null);
  }

  async function verify() {
    setVerifying(true); setVerifyError(null);
    const r = await callAction(() => verifyBankAccount(accountNumber, bankCode));
    setVerifying(false);
    if (r.ok) { setAccountName(r.accountName); setVerified(true); }
    else { setVerifyError(r.error); setVerified(false); setAccountName(''); }
  }

  const canVerify = /^\d{10}$/.test(accountNumber) && /^\d{3,6}$/.test(bankCode) && !verifying;
  const canSubmit = hasBankList
    ? /^\d{10}$/.test(accountNumber) && /^\d{3,6}$/.test(bankCode) && accountName.trim().length > 0 && verified && !addPending
    : !addPending;

  return (
    <form {...addKeep} className="panel" action={addAction}>
      <div className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Plus size={16} strokeWidth={2.2} /> Add payout account</div>
      <div className="panel-desc">
        Add your bank to receive member payments directly — no Paystack account needed, just your bank.
        {hasBankList ? ' Verify the account and confirm your password before it saves.' : ' Confirm your password before it saves.'}
      </div>

      {hasBankList ? (
        <>
          <input type="hidden" name="bank_name" value={bankName} readOnly />
          <input type="hidden" name="bank_code" value={bankCode} readOnly />
          <input type="hidden" name="account_number" value={accountNumber} readOnly />
          <div className="frow" style={{ marginTop: 12 }}>
            <div className="gf-form-group">
              <label className="gf-form-label" htmlFor="payout-bank">Bank</label>
              <HeldSelect id="payout-bank" className="gf-select" value={bankCode} onChange={(e) => pickBankByCode(e.target.value)}>
                <option value="">Select your bank…</option>
                {banks.map((b, i) => <option key={`${b.code}-${i}`} value={b.code}>{b.name}</option>)}
              </HeldSelect>
            </div>
            <div className="gf-form-group">
              <label className="gf-form-label" htmlFor="payout-account-number">Account number</label>
              <input id="payout-account-number" className="gf-input" value={accountNumber} onChange={(e) => onAccountNumber(e.target.value)} placeholder="10 digits" inputMode="numeric" maxLength={10} />
            </div>
          </div>
          <div className="gf-form-group">
            <label className="gf-form-label" htmlFor="payout-account-name">Account name</label>
            <input id="payout-account-name" className="gf-input" name="account_name" value={accountName} placeholder="Verify to fill this in from the bank" readOnly />
            <span className="gf-form-hint" style={{ color: 'var(--gf-text-muted)' }}>Verify the account below — this fills in automatically from the bank and can&rsquo;t be typed over, so it can&rsquo;t be spoofed.</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '2px 0 12px', flexWrap: 'wrap' }}>
            <button type="button" className="gf-btn gf-btn-secondary gf-btn-sm" onClick={verify} disabled={!canVerify}>
              {verifying ? 'Verifying…' : 'Verify account'}
            </button>
            {verified && accountName && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--gf-success)', fontWeight: 600, fontSize: '0.9rem' }}>
                <Check size={16} strokeWidth={2.4} /> Verified: {accountName}
              </span>
            )}
            {verifyError && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--gf-danger)', fontSize: '0.84rem' }}>
                <AlertCircle size={14} strokeWidth={2} /> {verifyError}
              </span>
            )}
          </div>
        </>
      ) : (
        // Paystack not configured (no bank list) — manual entry; still saves.
        <>
          <div className="frow" style={{ marginTop: 12 }}>
            <div className="gf-form-group"><label className="gf-form-label" htmlFor="payout-bank-name">Bank name</label><input id="payout-bank-name" className="gf-input" name="bank_name" placeholder="e.g. GTBank" required /></div>
            <div className="gf-form-group"><label className="gf-form-label" htmlFor="payout-bank-code">Bank code</label><input id="payout-bank-code" className="gf-input" name="bank_code" placeholder="e.g. 058" inputMode="numeric" required /></div>
          </div>
          <div className="frow">
            <div className="gf-form-group"><label className="gf-form-label" htmlFor="payout-account-number-2">Account number</label><input id="payout-account-number-2" className="gf-input" name="account_number" placeholder="10 digits" inputMode="numeric" maxLength={10} required /></div>
            <div className="gf-form-group"><label className="gf-form-label" htmlFor="payout-account-name-2">Account name</label><input id="payout-account-name-2" className="gf-input" name="account_name" required /></div>
          </div>
        </>
      )}

      <div className="gf-form-group" style={{ marginTop: 4, maxWidth: 260 }}>
        <label className="gf-form-label" htmlFor="payout-password">Confirm your password</label>
        <PasswordInput id="payout-password" className="gf-input" name="password" placeholder="Your account password" autoComplete="current-password" required />
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 6 }}>
        <button className="gf-btn gf-btn-primary" type="submit" disabled={!canSubmit}>
          {addPending ? 'Saving…' : 'Add account'}
        </button>
        {addState.ok && !addState.note && <span role="status" style={{ color: 'var(--gf-success)', fontSize: '0.84rem', fontWeight: 600 }}>Added ✓</span>}
        {addState.ok && addState.note && <span role="status" style={{ color: 'var(--gf-warning)', fontSize: '0.84rem', fontWeight: 600 }}>{addState.note}</span>}
        {addState.error && <span role="alert" style={{ color: 'var(--gf-danger)', fontSize: '0.84rem', fontWeight: 600 }}>{addState.error}</span>}
      </div>
    </form>
  );
}
