'use client';

import { watDateISO } from '@/lib/format';

import { useState } from 'react';
import { Plus, AlertCircle, Check } from 'lucide-react';
import { logExpense, type FState } from '@/lib/actions/facility';
import { EXPENSE_CATEGORIES } from '@/lib/facility';
import { useKeepFormValues } from '@/lib/use-keep-form-values';
import { useServerAction } from '@/lib/use-server-action';

const INIT: FState = { ok: false, error: null };

// Inline "Log expense" affordance for the Facility page — a trigger that
// expands into a small form and revalidates the page on save.
export function ExpenseForm() {
  const [open, setOpen] = useState(false);
  // Nothing on the server recognises a repeat, and two identical expenses on
  // one day are normal, so an unanswered save asks for a check before a retry.
  const [state, action, pending] = useServerAction(logExpense, INIT, { notTwice: true });
  const keep = useKeepFormValues(state);
  // Close the form once for each expense that is saved.
  const [seen, setSeen] = useState(state);
  const [saved, setSaved] = useState(false);
  if (state !== seen) { setSeen(state); if (state.ok) { setOpen(false); setSaved(true); } }

  if (!open) {
    return (
      <button type="button" className="link" onClick={() => { setOpen(true); setSaved(false); }} style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <Plus strokeWidth={2} size={14} /> Log{saved && <Check size={14} strokeWidth={2.6} style={{ marginLeft: 4, color: 'var(--gf-brand)' }} />}
      </button>
    );
  }

  return (
    <form {...keep} action={action} aria-busy={pending} style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '4px 0 10px' }}>
      <select className="gf-select" name="category" aria-label="Expense category" defaultValue="utilities">
        {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
      </select>
      <input className="gf-input" name="amount" aria-label="Amount in naira" type="number" min="0.01" step="0.01" placeholder="Amount (₦)" required />
      <input className="gf-input" name="description" aria-label="Expense description" placeholder="Description (optional)" />
      <input className="gf-input" name="expense_date" aria-label="Expense date" type="date" defaultValue={watDateISO()} />
      {state.error && <span role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--gf-danger)', fontSize: '0.82rem' }}><AlertCircle size={14} strokeWidth={2} /> {state.error}</span>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="gf-btn gf-btn-primary gf-btn-sm" type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save expense'}</button>
        <button className="gf-btn gf-btn-secondary gf-btn-sm" type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}
