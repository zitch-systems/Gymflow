import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/lib/ai/types';
import type { WhatsAppGym, WhatsAppGymSettings } from '@/lib/whatsapp/settings';
import { fakeDb, type Row } from './fake-supabase';

// What the WhatsApp assistant is told when it looks something up. It repeats
// that to the member, so a half-truth here is a wrong answer there.

const db = fakeDb();
const m = vi.hoisted(() => ({ chat: vi.fn() }));
vi.mock('@/lib/ai/chat', () => ({ chat: m.chat }));
vi.mock('@/lib/ai/settings', () => ({
  isUnavailable: () => false, recordUsage: vi.fn(),
  resolveAi: async () => ({ slug: 'any', baseUrl: null, apiKey: 'key', model: 'model', systemPrompt: null, temperature: 0, maxTokens: 200 }),
}));

import { askAssistant } from '@/lib/ai/assistant';

const gym = { id: 'gym', name: 'Iron Temple', subscription_plan: 'growth' } as WhatsAppGym;

/** Asks a question that makes the model use one tool, and returns what it was told. */
async function lookedUp(tool: string, memberId: string | null = 'ada') {
  m.chat.mockReset()
    .mockResolvedValueOnce({ ok: true, text: '', toolCalls: [{ id: 'call', name: tool, input: {} }], inputTokens: 1, outputTokens: 1 })
    .mockResolvedValueOnce({ ok: true, text: 'Here you are.', toolCalls: [], inputTokens: 1, outputTokens: 1 });
  const answer = await askAssistant(db.client as never, {
    gym, settings: { aiEnabled: true } as WhatsAppGymSettings, memberId, memberName: 'Ada', message: 'A question',
  });
  expect(answer).toEqual({ ok: true, text: 'Here you are.', usedTools: [tool] });
  const sent = m.chat.mock.calls[1][0].messages as ChatMessage[];
  return JSON.parse((sent[sent.length - 1] as { content: string }).content);
}

/** What the member's payments say about a private trainer. */
let trainer: Row[] = [];
db.functions.member_trainer_time = () => trainer;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.reset();
  trainer = [];
  db.tables.member_subscriptions = [{
    id: 'sub', gym_id: 'gym', member_id: 'ada', status: 'active', start_date: '2026-12-01', end_date: '2026-12-31',
    auto_debit_enabled: false, pause_start: null, pause_end: null, membership_plans: { name: 'Monthly' },
  }];
});

describe('a member asking the assistant about their membership', () => {
  // The status alone says "pause_requested", which sounds as if they are out.
  it.each([
    ['asked for a freeze', { status: 'pause_requested', pause_start: '2026-12-26', pause_end: '2027-01-02' }, true, 10, /not decided yet\. They can train as usual/],
    ['has one booked', { pause_start: '2026-12-26', pause_end: '2027-01-02' }, true, 10, /not started\. They can train until it does/],
    ['is frozen, and keeps the days they had', { status: 'paused', pause_start: '2026-12-20', pause_end: '2027-01-02' }, false, 12, /cannot check in, and they keep all/],
  ])('who %s', async (_who, change, active, days, what) => {
    Object.assign(db.tables.member_subscriptions[0], change);
    expect(await lookedUp('get_membership')).toMatchObject({
      active, days_remaining: days, expires_on: '2026-12-31',
      freeze: { what: expect.stringMatching(what), from: change.pause_start, back_on: '2027-01-02' },
    });
  });

  it('hears of no freeze when there is none', async () => {
    expect(await lookedUp('get_membership')).toMatchObject({ active: true, plan: 'Monthly', freeze: null, private_trainer: null });
  });

  // They pay for one without knowing who it will be, and nothing ever told them.
  it.each([
    ['has a private trainer', { trainer_id: 'emeka', trainer_name: 'Emeka Obi', matched_until: '2027-01-20' }, 'Emeka Obi · until 20 Jan 2027'],
    ['is waiting for one', { trainer_id: null, trainer_name: null, matched_until: null }, 'Your gym is choosing one · until 20 Jan 2027'],
  ])('who %s', async (_who, coach, line) => {
    trainer = [{ member_id: 'ada', starts_on: '2026-12-21', ends_on: '2027-01-20', ...coach }];
    expect(await lookedUp('get_membership')).toMatchObject({ active: true, private_trainer: line });
  });

  it('still hears about the membership when only the trainer can’t be read', async () => {
    db.fail('member_trainer_time');
    expect(await lookedUp('get_membership')).toMatchObject({ active: true, plan: 'Monthly', private_trainer: null });
  });

  // It used to be told there was no membership.
  it('is told to ask again when it can’t be read', async () => {
    db.fail('member_subscriptions');
    expect(await lookedUp('get_membership')).toEqual({ error: expect.stringMatching(/could not be looked up just now/) });
  });
});

describe('asking about classes', () => {
  const slot = (day: number, time: string, more = {}) => ({
    id: `${day}-${time}`, gym_id: 'gym', day_of_week: day, start_time: time, is_active: true, classes: { name: 'Spin', instructor: 'Tunde' }, ...more,
  });

  // From the first ten class times of the week, it said there was nothing on Fridays.
  it('knows the whole week, who teaches, and which classes are off', async () => {
    db.tables.class_schedules = [
      ...[1, 2, 3, 4].flatMap((day) => ['06:00:00', '12:00:00', '18:00:00'].map((time) => slot(day, time))),
      slot(5, '18:00:00', { classes: { name: 'Yoga', instructor: ' ' } }), slot(6, '09:00:00', { is_active: false }),
    ];
    const week = await lookedUp('get_classes', null);
    expect(week).toHaveLength(13);
    expect(week[0]).toEqual({ name: 'Spin', day: 'Monday', startTime: '06:00:00', instructor: 'Tunde' });
    expect(week[12]).toEqual({ name: 'Yoga', day: 'Friday', startTime: '18:00:00', instructor: null });
  });
});

it('gives somebody who hasn’t signed in no way to look at a membership', async () => {
  await lookedUp('get_packages', null);
  expect(m.chat.mock.calls[0][0].tools.map((t: { name: string }) => t.name).sort()).toEqual(['get_classes', 'get_gym_info', 'get_packages']);
  expect(await lookedUp('get_membership', null)).toEqual({ error: expect.stringMatching(/Not signed in/) });
});
