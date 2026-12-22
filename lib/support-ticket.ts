// A message from the contact form, as it is kept in support_tickets.
//
// The form is public, so the sender has no account to point at: who they are is
// written into the top of the body. Writing and reading that live here together
// so they can't drift apart. Pure, so the tests use it directly.

/** Anything on its own line at the top of the body has to stay on one line, or a
 *  name with a line break in it could pass for a different sender. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

export function contactTicket(o: { name: string; email: string; gymName: string; topic: string; message: string }): { subject: string; body: string } {
  const name = oneLine(o.name);
  const gym = oneLine(o.gymName);
  return {
    subject: `${o.topic} — ${name}`,
    body: [`From: ${name} <${o.email}>`, ...(gym ? [`Gym: ${gym}`] : []), '', o.message || '(no message)'].join('\n'),
  };
}

export type ContactTicket = {
  topic: string;
  /** Null when the ticket didn't come from the form: then `message` is the whole body. */
  name: string | null;
  email: string | null;
  /** What the sender typed. Nobody has checked that they work there. */
  gym: string | null;
  message: string;
};

export function readContactTicket(subject: string, body: string | null): ContactTicket {
  const text = (body ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const from = /^From: (.*) <([^<>\s]+@[^<>\s]+)>$/.exec(lines[0]);
  if (!from) return { topic: subject, name: null, email: null, gym: null, message: text.trim() };
  const [, name, email] = from;
  const gym = /^Gym: (.+)$/.exec(lines[1] ?? '')?.[1] ?? null;
  const signature = ` — ${name}`;
  return {
    topic: subject.endsWith(signature) ? subject.slice(0, -signature.length) : subject,
    name, email, gym,
    message: lines.slice(gym ? 2 : 1).join('\n').trim(),
  };
}

/** A link that starts a reply. Each half of the address is encoded because the
 *  sender typed it: `x?bcc=…` would otherwise add its own recipients. */
export function replyHref(email: string, topic: string): string {
  const to = email.split('@').map(encodeURIComponent).join('@');
  return `mailto:${to}?subject=${encodeURIComponent(`Re: ${topic}`)}`;
}
