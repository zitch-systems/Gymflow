import { describe, expect, it } from 'vitest';
import { paidAfterReminder, reminderChannelNames, reminderChannels } from '@/lib/reminders';

describe('what the Reminders page says about a reminder', () => {
  it('stores the app always, then whatever else was sent', () => {
    expect(reminderChannels([])).toBe('in_app');
    expect(reminderChannels([{ email: false, whatsapp: false }, { email: true, whatsapp: false }])).toBe('in_app+email');
    expect(reminderChannels([{ email: false, whatsapp: true }, { email: true, whatsapp: false }])).toBe('in_app+email+whatsapp');
  });

  it.each([
    ['in_app', 'App'], ['in_app+email', 'App and email'], ['in_app+email+whatsapp', 'App, email and WhatsApp'],
    [null, 'App'], ['sms', 'Sms'],
  ])('reads %s as "%s"', (stored, words) => { expect(reminderChannelNames(stored)).toBe(words); });

  it('counts the people who paid after they were reminded, once each', () => {
    const reminders = [
      { user_id: 'ada', created_at: '2026-12-01T09:00:00Z' }, { user_id: 'ada', created_at: '2026-12-05T09:00:00Z' },
      { user_id: 'ben', created_at: '2026-12-05T09:00:00Z' }, { user_id: 'chi', created_at: '2026-12-05T09:00:00Z' },
    ];
    const payments = [
      { member_id: 'ada', created_at: '2026-12-02T10:00:00Z' }, { member_id: 'ada', created_at: '2026-12-06T10:00:00Z' },
      { member_id: 'ben', created_at: '2026-12-04T10:00:00Z' }, // Paid before the reminder.
      { member_id: 'dan', created_at: '2026-12-06T10:00:00Z' }, // Never reminded.
      { member_id: null, created_at: '2026-12-06T10:00:00Z' },
    ];
    expect(paidAfterReminder(reminders, payments)).toBe(1);
  });
});
