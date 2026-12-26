import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailText } from './email-text';
import { fakeDb, type Row } from './fake-supabase';

// What owners, members and GymFlow's own operators read about a free trial,
// while it runs and once it is over.

const memory = fakeDb();
const who = vi.hoisted(() => ({ gym: {} as Record<string, unknown>, billing: {} as Record<string, unknown> }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => memory.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => memory.client }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ ...memory.client, auth: { getUser: async () => ({ data: { user: { id: 'ada' } }, error: null }) } }),
}));
vi.mock('@/lib/auth/dal', () => ({
  requireMember: async () => ({ user: { id: 'ada' }, gym: who.gym, link: { joined_at: null } }),
  getProfile: async () => ({ full_name: 'Ada' }),
  requireStaff: async () => ({ user: { id: 'owner' }, gym: who.gym, role: 'gym_owner' }),
  requirePlatformAdmin: async () => ({ id: 'operator' }),
  getGymBillingStatus: async () => who.billing,
}));
vi.mock('@/lib/auth/actions', () => ({ signOut: vi.fn() }));
vi.mock('@/lib/actions/platform-billing', () => ({ startPlatformSubscription: vi.fn(), cancelPlatformSubscription: vi.fn(), changePlatformCard: vi.fn() }));
vi.mock('@/lib/actions/platform-gym', () => ({ setGymStatus: vi.fn(), extendGymTrial: vi.fn(), setGymSubscription: vi.fn(), setGymCommission: vi.fn() }));
vi.mock('@/lib/actions/member-billing', () => ({ cancelAutoRenewSelf: vi.fn(), changeAutoRenewCard: vi.fn() }));
vi.mock('@/lib/actions/onboard', () => ({ provisionGym: vi.fn() }));
/** The emails GymFlow has sent to owners. */
const sent = vi.hoisted(() => ({ mails: [] as import('@/lib/email/layout').EmailContent[] }));
vi.mock('@/lib/email/send', async (original) => ({
  ...await original<typeof import('@/lib/email/send')>(),
  sendPlatformEmail: async (mail: (typeof sent.mails)[number]) => { sent.mails.push(mail); return { ok: true }; },
}));
vi.mock('@/lib/email/recipients', async (original) => ({
  ...await original<typeof import('@/lib/email/recipients')>(),
  adminOrNull: () => memory.client, getGymOwnerEmails: async () => ['owner@example.com'],
}));
/** What an action has answered. Rendering on its own never gets that far. */
const answered = vi.hoisted(() => ({ state: null as unknown }));
vi.mock('@/lib/use-server-action', async (original) => {
  const real = await original<typeof import('@/lib/use-server-action')>();
  return { ...real, useServerAction: (...args: Parameters<typeof real.useServerAction>) => {
    const [state, action, pending] = real.useServerAction(...args);
    return [answered.state ?? state, action, pending];
  } };
});
vi.mock('next/navigation', async (original) => ({
  ...await original<typeof import('next/navigation')>(),
  useRouter: () => ({ refresh() {} }), usePathname: () => '/dashboard/profile',
}));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => React.createElement('a', null, children) }));

const AdminBilling = (await import('@/app/(admin)/admin/billing/page')).default;
const MemberProfile = (await import('@/app/(member)/dashboard/profile/page')).default;
const SuperOnboard = (await import('@/app/(superadmin)/superadmin/onboard/page')).default;
const SuperGymDetail = (await import('@/app/(superadmin)/superadmin/gyms/[id]/page')).default;
const { BillingWall } = await import('@/components/admin/billing-wall');
const { trialEnded, trialEnding } = await import('@/lib/email/templates/platform');
const { featuresFor, gymCanUse } = await import('@/lib/entitlements');
const { GET: dailyJob } = await import('@/app/api/cron/route');
const { requireApiMember } = await import('@/lib/api-app');

const FAR = '2999-01-07T09:00:00.000Z';
const OVER = '2026-01-07T09:00:00.000Z';
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

beforeEach(() => {
  memory.reset();
  answered.state = null;
  sent.mails = [];
  vi.stubGlobal('React', React);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the owner’s Billing page', () => {
  const read = async (plan: string, billing: Row) => {
    who.gym = { id: 'gym', name: 'Iron Temple', subscription_plan: plan };
    who.billing = billing;
    return text(renderToStaticMarkup(await AdminBilling({ searchParams: Promise.resolve({}) })));
  };

  it('says the trial includes everything in Growth, and until when', async () => {
    expect(await read('growth', { subscription_status: 'trial', trial_ends_at: FAR }))
      .toContain('Your free trial includes everything in Growth until 7 Jan 2999');
  });

  it('gives no date for a trial without one', async () => {
    const page = await read('growth', { subscription_status: 'trial', trial_ends_at: null });
    expect(page).toMatch(/Your free trial includes everything in Growth (?!until)/);
  });

  // One that paid monthly before, and was then given a trial by us.
  it.each([
    ['trial', 'Free trial Billing — Price — Trial ends'],
    ['active', 'Active Billing Monthly Price ₦23,999 /mo'],
  ])('quotes a price only to a gym that is charged (%s)', async (status, line) => {
    expect(await read('growth', { subscription_status: status, trial_ends_at: FAR, subscription_billing_cycle: 'monthly' }))
      .toContain(line);
  });

  it.each([
    ['a gym that pays', 'growth', { subscription_status: 'active', trial_ends_at: FAR }, 'Features on your Growth plan'],
    ['a trial we put on Starter by hand', 'starter', { subscription_status: 'trial', trial_ends_at: FAR }, 'Features on your Starter plan'],
  ])('names the plan of %s', async (_who, plan, billing, line) => {
    const page = await read(plan, billing);
    expect(page).toContain(line);
    expect(page).not.toContain('Your free trial includes');
  });
});

describe('the owner’s console once a trial is over', () => {
  // As above: it paid monthly before, so its billing period is still on record.
  it.each([
    ['trial_expired', false],
    ['suspended', true],
  ] as const)('marks a plan as theirs only if they had one (%s: %s)', (state, theirs) => {
    const wall = text(renderToStaticMarkup(React.createElement(BillingWall, { state, gymName: 'Iron Temple', currentTier: 'starter', currentCycle: 'monthly' })));
    expect(wall).toContain('Choose Starter');
    expect(wall.includes('Starter Current')).toBe(theirs);
  });
});

describe('the emails about a trial', () => {
  const billingUrl = 'https://app.gymflow.ng/admin/billing';
  const about = { gymName: 'Iron Temple', trialEndDate: '7 January 2027', billingUrl, keepsMemberApp: false, earlyGym: false };
  const ending = () => emailText(trialEnding({ ...about, daysLeft: 3 }));
  const ended = () => emailText(trialEnded(about));

  // "Pick a plan and nothing about your gym changes" stopped being true: on
  // Starter the member app, check-in, classes and WhatsApp go.
  it('say before the end what each plan keeps', () => {
    expect(ending()).toContain('Growth keeps everything you have now');
    expect(ending()).toContain('Starter keeps the admin console, unlimited members, Paystack subscriptions and email reminders');
    expect(ending()).not.toContain('nothing about your gym changes');
    // Written out in the sentence above, so a change to the plan has to change it.
    expect(featuresFor('starter').sort()).toEqual(['email_reminders', 'paystack_subscriptions']);
  });

  it('say that members lose their app when it ends', () => {
    expect(ending()).toMatch(/your members can’t use their app/i);
    expect(ended()).toMatch(/your members can’t use their app/i);
  });

  describe('to a gym whose members keep their app', () => {
    const lose = /your members can’t use their app/i;
    const day = 86_400_000;
    const gym = (name: string, ends: number, early = false): Row => ({
      id: name, name, status: 'active', subscription_plan: 'growth', subscription_status: 'trial',
      trial_ends_at: new Date(Date.now() + ends * day).toISOString(), legacy_full_access: early,
    });
    /** What the daily job writes to each of these gyms. */
    const mailTo = async (...gyms: Row[]) => {
      memory.tables.gyms = gyms;
      vi.stubEnv('CRON_SECRET', 'expected-secret');
      vi.stubEnv('RESEND_API_KEY', 'test-only');
      await dailyJob(new Request('https://gymflow.example/api/cron', { headers: { authorization: 'Bearer expected-secret' } }));
      vi.unstubAllEnvs();
      const mail = Object.fromEntries(sent.mails.map((m) => [gyms.find((g) => m.subject.includes(String(g.name)))?.name, emailText(m)]));
      expect(Object.keys(mail).sort()).toEqual(gyms.map((g) => g.name).sort());
      return mail;
    };

    // Gyms that joined before Starter lost the member app keep it on any plan.
    it('say so to an early gym', async () => {
      memory.functions.plan_after_trial = () => 'starter';
      const mail = await mailTo(gym('new, ending', 3), gym('early, ending', 3, true), gym('new, over', -1), gym('early, over', -1, true));
      expect(mail['new, ending']).toMatch(lose);
      expect(mail['new, over']).toMatch(lose);
      expect(mail['early, over']).not.toMatch(lose);
      expect(mail['early, over']).toContain('The admin console is locked until you’re on a plan.');
      expect(mail['early, ending']).not.toMatch(lose);
      expect(mail['early, ending']).toContain('The admin console locks.');
      // Written out, so a change to what they keep has to change it.
      expect(mail['early, ending']).toContain('Starter keeps the admin console, unlimited members, Paystack subscriptions, email reminders, the member app, check-in, the instructor portal, WhatsApp and the AI assistant.');
      const early = { subscription_plan: 'starter', legacy_full_access: true };
      expect(featuresFor('growth').filter((f) => gymCanUse(early, f)).sort())
        .toEqual(['ai_assistant', 'email_reminders', 'instructor_portal', 'member_app', 'paystack_subscriptions', 'qr_checkin', 'whatsapp_reminders']);
    });

    // It paid for Growth, stopped, and we gave it a trial. It goes back to Growth
    // after that, but would lose the app by picking Starter.
    it('don’t say it to one that goes back to Growth', async () => {
      memory.functions.plan_after_trial = ({ p_gym_id }) => (String(p_gym_id).startsWith('paid') ? 'growth' : 'starter');
      const mail = await mailTo(gym('paid, ending', 3), gym('paid, over', -1), gym('new, ending', 3), gym('new, over', -1));
      expect(mail['paid, ending']).not.toMatch(lose);
      expect(mail['paid, ending']).toContain('Starter keeps the admin console, unlimited members, Paystack subscriptions and email reminders.');
      expect(mail['paid, over']).not.toMatch(lose);
      expect(mail['new, ending']).toMatch(lose);
      expect(mail['new, over']).toMatch(lose);
    });

    it('go out without it when we can’t tell', async () => {
      memory.fail('plan_after_trial', 'rpc');
      const mail = await mailTo(gym('new, over', -1));
      expect(mail['new, over']).toContain('The admin console is locked until you’re on a plan.');
      expect(mail['new, over']).not.toMatch(lose);
    });
  });
});

describe('a member whose gym’s trial is over', () => {
  const membership = (more: Row): Row => ({
    id: 'sub', gym_id: 'gym', member_id: 'ada', status: 'active', end_date: '2027-01-20',
    auto_debit_enabled: false, paystack_subscription_code: null, ...more,
  });
  const charged = { auto_debit_enabled: true, paystack_subscription_code: 'SUB_1' };
  const open = async () => renderToStaticMarkup(await MemberProfile());

  beforeEach(() => { who.gym = { id: 'gym', name: 'Iron Temple', status: 'active', subscription_plan: 'starter', legacy_full_access: false }; });

  // Paying is on every plan. Check-in and classes went with Growth.
  it('still reaches their membership and payments, and nothing the plan leaves out', async () => {
    const page = text(await open());
    expect(page).toContain('Wallet & billing');
    expect(page).not.toContain('My check-in code');
    expect(page).not.toContain('Classes & bookings');
  });

  // Staff can't do it for them: their console is locked as well.
  it('can still turn auto-renew off', async () => {
    memory.tables.member_subscriptions = [membership(charged)];
    const page = await open();
    expect(text(page)).toContain('Auto-renew is on');
    expect(page).toContain('name="subId" value="sub"');
  });

  // By then the page knows it is off, and there is no switch left to show.
  it('is told that it worked', async () => {
    answered.state = { ok: true, error: null };
    memory.tables.member_subscriptions = [membership({ paystack_subscription_code: 'SUB_1' })];
    expect(text(await open())).toContain('Auto-renew off');
  });

  it('is shown the membership that is still being charged, not the newest', async () => {
    memory.tables.member_subscriptions = [membership({ id: 'newer', end_date: '2027-03-20' }), membership({ id: 'older', ...charged })];
    expect(await open()).toContain('name="subId" value="older"');
  });

  it.each([
    ['nobody is charging them', membership({})],
    ['they have turned it off', membership({ ...charged, auto_debit_enabled: false })],
    ['there is nothing at Paystack to turn off', membership({ ...charged, paystack_subscription_code: null })],
    ['it is somebody else’s', membership({ member_id: 'ben', ...charged })],
    ['it is at another gym', membership({ gym_id: 'other', ...charged })],
  ])('sees nothing about auto-renew when %s', async (_why, row) => {
    memory.tables.member_subscriptions = [row];
    const page = await open();
    expect(text(page)).not.toContain('Auto-renew');
  });

  it('gets "try again" when we can’t tell whether they are being charged', async () => {
    memory.fail('member_subscriptions');
    await expect(open()).rejects.toThrow('could not be loaded');
  });

  // It has no screen for this: it shows the sentence it is answered with.
  describe('on the phone app', () => {
    const GYM = '11111111-1111-4111-8111-111111111111';
    const told = async () => {
      const asked = await requireApiMember(new Request('https://www.gymflow.ng/api/app/me', {
        headers: { authorization: 'Bearer token', 'x-gym-id': String(who.gym.id) },
      }));
      if (asked.ok) throw new Error('was let in');
      return { status: asked.res.status, ...(await asked.res.json() as { error: string; code: string }) };
    };

    beforeEach(() => {
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.test');
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public');
      who.gym.id = GYM;
      memory.tables.gyms = [{ ...who.gym, slug: 'iron-temple' }];
      memory.tables.gym_member_links = [{ id: 'link', user_id: 'ada', gym_id: GYM, is_active: true, joined_at: '2026-12-01' }];
    });
    afterEach(() => vi.unstubAllEnvs());

    it('is told where to turn auto-renew off', async () => {
      memory.tables.member_subscriptions = [membership({ gym_id: GYM, ...charged })];
      const answer = await told();
      expect(answer).toMatchObject({ status: 403, code: 'plan_locked' });
      expect(answer.error).toContain('Please contact the gym directly.');
      expect(answer.error).toContain('Auto-renew is still on. You can turn it off at iron-temple.gymflow.ng.');
    });

    // There is no switch for them there. That page says the gym is suspended, or
    // opens the gym they joined last.
    it.each([
      ['the gym is suspended', () => { memory.tables.gyms[0].status = 'suspended'; }],
      ['they have joined another gym since', () => {
        memory.tables.gym_member_links.push({ id: 'newer', user_id: 'ada', gym_id: 'other', is_active: true, joined_at: '2026-12-20' });
      }],
    ])('isn’t sent to the website for that when %s', async (_why, change) => {
      memory.tables.member_subscriptions = [membership({ gym_id: GYM, ...charged })];
      change();
      const { error } = await told();
      expect(error).toContain('Auto-renew is still on.');
      expect(error).not.toContain('gymflow.ng');
    });

    it('is still sent there when the other gym is one they joined before, or left', async () => {
      memory.tables.member_subscriptions = [membership({ gym_id: GYM, ...charged })];
      memory.tables.gym_member_links.push(
        { id: 'older', user_id: 'ada', gym_id: 'other', is_active: true, joined_at: '2026-01-20' },
        { id: 'left', user_id: 'ada', gym_id: 'third', is_active: false, joined_at: '2026-12-20' },
      );
      expect((await told()).error).toContain('turn it off at iron-temple.gymflow.ng');
    });

    it('hears nothing of auto-renew when it is off', async () => {
      memory.tables.member_subscriptions = [membership({ gym_id: GYM, paystack_subscription_code: 'SUB_1' })];
      const answer = await told();
      expect(answer).toMatchObject({ status: 403, code: 'plan_locked' });
      expect(answer.error).not.toMatch(/auto-renew/i);
    });

    it('gets "try again" when we can’t tell', async () => {
      memory.fail('member_subscriptions');
      expect(await told()).toMatchObject({ status: 503, code: 'retryable' });
    });
  });
});

describe('the operator’s console', () => {
  const settings = (days: number) => { memory.tables.platform_settings = [{ default_commission_pct: '5.00', default_trial_days: days }]; };

  it('says what a new gym’s trial includes, and asks for no plan', async () => {
    settings(14);
    const page = renderToStaticMarkup(await SuperOnboard());
    expect(text(page)).toContain('a 14-day trial with everything in Growth');
    expect(page).not.toContain('name="plan"');
  });

  it('promises no trial when there is none', async () => {
    settings(0);
    const page = text(renderToStaticMarkup(await SuperOnboard()));
    expect(page).toContain('with no trial');
    expect(page).not.toContain('everything in Growth');
  });

  it.each([
    ['on its trial', { subscription_status: 'trial', trial_ends_at: FAR }, 'Growth Nothing to pay during the trial'],
    ['that pays', { subscription_status: 'active', trial_ends_at: OVER }, 'Growth ₦23,999 /mo'],
  ])('shows the right price for a gym %s', async (_which, billing, line) => {
    const id = '11111111-1111-4111-8111-111111111111';
    memory.tables.gyms = [{ id, name: 'Iron Temple', slug: 'iron-temple', status: 'active', subscription_plan: 'growth' }];
    memory.functions.gym_private_settings = () => [];
    memory.functions.gym_billing_status = () => [{ id, subscription_billing_cycle: null, ...billing }];
    memory.functions.gym_reporting_summary = () => null;
    expect(text(renderToStaticMarkup(await SuperGymDetail({ params: Promise.resolve({ id }) })))).toContain(line);
  });
});
