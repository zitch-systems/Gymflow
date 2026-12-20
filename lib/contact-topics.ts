// The topics the marketing contact form offers. The server only accepts these:
// the topic is echoed in bold in an email sent to whatever address was typed,
// so free text there would let anyone put their own words in GymFlow's mail.
export const CONTACT_TOPICS = [
  'Booking a demo',
  'Pricing & plans',
  'Migrating from another system',
  'Partnership',
  'Something else',
] as const;
export type ContactTopic = (typeof CONTACT_TOPICS)[number];

export function contactTopic(raw: unknown): ContactTopic {
  const text = String(raw ?? '').trim();
  return (CONTACT_TOPICS as readonly string[]).includes(text) ? (text as ContactTopic) : 'Something else';
}
