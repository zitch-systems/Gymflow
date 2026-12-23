'use client';

import { useEffect, useRef } from 'react';
import { AlertCircle, Check, Mail, RotateCcw } from 'lucide-react';
import { setTicketStatus, type TicketState } from '@/lib/actions/support';
import { useServerAction } from '@/lib/use-server-action';

const INIT: TicketState = { ok: false, error: null };

export type TicketCard = {
  id: string;
  topic: string;
  message: string;
  isOpen: boolean;
  high: boolean;
  /** Who, from where and when, ready to show. */
  details: string;
  /** How long it has been waiting. Null once resolved. */
  waited: string | null;
  email: string | null;
  reply: string | null;
};

/** The messages, and the one action on them. A message leaves the list as soon
 *  as it is resolved, taking its button with it, so the outcome is said above
 *  the list and the keyboard's place moves there. */
export function TicketList({ tickets }: { tickets: TicketCard[] }) {
  const [state, action, pending] = useServerAction(setTicketStatus, INIT);
  const outcome = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (state !== INIT) outcome.current?.focus();
  }, [state]);

  return (
    <>
      {state.message && <p ref={outcome} tabIndex={-1} role="status" className="act-fb ok"><Check size={15} strokeWidth={2.5} /> {state.message}</p>}
      {state.error && <p ref={outcome} tabIndex={-1} role="alert" className="act-fb err"><AlertCircle size={15} strokeWidth={2} /> {state.error}</p>}
      {tickets.map((t) => (
        <article className="ticket" key={t.id} aria-labelledby={`ticket-${t.id}`}>
          <div className="ticket-h">
            <h2 id={`ticket-${t.id}`}>{t.topic}</h2>
            {t.high && <span className="gf-badge gf-badge-danger">High priority</span>}
            {t.waited && <span className="gf-badge gf-badge-warning">Waiting · {t.waited}</span>}
            {!t.isOpen && <span className="gf-badge gf-badge-success">Resolved</span>}
          </div>
          <small>{t.details}</small>
          <p>{t.message}</p>
          <form action={action} className="ticket-acts">
            <input type="hidden" name="id" value={t.id} />
            <input type="hidden" name="status" value={t.isOpen ? 'resolved' : 'open'} />
            {t.reply && <a className="gf-btn gf-btn-secondary gf-btn-sm" href={t.reply}><Mail size={15} strokeWidth={1.9} /> Reply to {t.email}</a>}
            <button className="gf-btn gf-btn-ghost gf-btn-sm" type="submit" disabled={pending} aria-describedby={`ticket-${t.id}`}>
              {t.isOpen
                ? <><Check size={15} strokeWidth={2} /> Mark resolved</>
                : <><RotateCcw size={15} strokeWidth={1.9} /> Open again</>}
            </button>
          </form>
        </article>
      ))}
    </>
  );
}
