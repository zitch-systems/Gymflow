'use client';

import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { bookClass, cancelBooking } from '@/lib/actions/booking';
import type { BookState } from '@/lib/booking-core';
import { useServerAction } from '@/lib/use-server-action';

const INIT: BookState = { ok: false, error: null };

export function BookButton({ scheduleId }: { scheduleId: string }) {
  const [state, action, pending] = useServerAction(bookClass, INIT);
  // Matches the schedule card's booked state in revamp/member.html.
  if (state.ok) return state.waitlisted
    ? <span role="status" className="gf-badge gf-badge-warning" style={{ padding: '5px 9px' }}>Waitlisted</span>
    : <span role="status" className="gf-badge gf-badge-success" style={{ padding: '5px 9px' }}>Booked</span>;
  return (
    <form action={action} className="bk-form" aria-busy={pending}>
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <button className="bk-btn" disabled={pending} type="submit">
        {pending ? 'Booking…' : <><Plus size={14} strokeWidth={2.6} /> Book</>}
      </button>
      {state.error && <span className="bk-err" role="alert">{state.error}</span>}
    </form>
  );
}

// Full-width booking button for the class-detail page (revamp/member.html
// classdetail .cd-book). Same action + waitlist handling as BookButton, styled
// as a large primary CTA instead of the compact schedule-row button.
export function BookButtonLarge({ scheduleId }: { scheduleId: string }) {
  const [state, action, pending] = useServerAction(bookClass, INIT);
  if (state.ok) {
    return (
      <div className="gf-btn gf-btn-full gf-btn-lg" style={{ background: 'var(--gf-success-soft)', color: 'var(--gf-success)', cursor: 'default', justifyContent: 'center' }} role="status">
        {state.waitlisted ? 'Added to waitlist' : 'You’re booked ✓'}
      </div>
    );
  }
  return (
    <form action={action} aria-busy={pending}>
      <input type="hidden" name="scheduleId" value={scheduleId} />
      <button className="gf-btn gf-btn-primary gf-btn-full gf-btn-lg" disabled={pending} type="submit">
        {pending ? 'Booking…' : <><Plus size={18} strokeWidth={2.4} /> Book your spot</>}
      </button>
      {state.error && <p className="bk-err" role="alert" style={{ marginTop: 8, textAlign: 'center' }}>{state.error}</p>}
    </form>
  );
}

export function CancelButton({ bookingId }: { bookingId: string }) {
  const [state, action, pending] = useServerAction(cancelBooking, INIT);
  // Two-step: a single mis-tap on a phone used to drop the booking (and the
  // row vanishes on refresh, so there was no visible undo). The first tap asks;
  // "Yes, cancel" submits. Focus follows the swap so keyboard users keep place.
  const [confirming, setConfirming] = useState(false);
  const yesRef = useRef<HTMLButtonElement>(null);
  const askRef = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (confirming) yesRef.current?.focus();
    else if (asked.current) askRef.current?.focus();
  }, [confirming]);
  if (state.ok) return <span className="bk-cancelled" role="status">Cancelled</span>;
  if (!confirming) {
    return (
      <button ref={askRef} className="cancel" type="button" aria-label="Cancel booking"
        onClick={() => { asked.current = true; setConfirming(true); }}>
        Cancel
      </button>
    );
  }
  return (
    <form action={action} aria-busy={pending} className="bk-confirm" role="group" aria-label="Cancel this booking?">
      <input type="hidden" name="bookingId" value={bookingId} />
      <button ref={yesRef} className="cancel cancel-yes" disabled={pending} type="submit">
        {pending ? 'Cancelling…' : 'Yes, cancel'}
      </button>
      <button className="cancel" disabled={pending} type="button" onClick={() => setConfirming(false)}>Keep</button>
      {state.error && <p className="bk-err" role="alert">{state.error}</p>}
    </form>
  );
}
