import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailText } from './email-text';
import { fakeDb } from './fake-supabase';

// Starter sells "Paystack subscriptions" and "Email reminders", and a new gym's free
// trial is on Starter. Yet the whole member area was closed to it: people who joined,
// scanned the gym's payment QR or pressed "Renew" in a reminder met a dead end.
// Paying, receipts and the profile belong to every plan; the home screen, check-in
// and classes are Growth.

const db = fakeDb();
// `legacy`: the gym existed before the member app became Growth-only, and keeps it.
const deps = vi.hoisted(() => ({ plan: 'starter', legacy: false }));
const gym = () => ({
  id: 'gym', name: 'Flex Gym', slug: 'flex', status: 'active', subscription_plan: deps.plan, legacy_full_access: deps.legacy,
  member_code: 'FLEX01', logo_url: null, brand_color: null,
});
vi.mock('@/lib/auth/dal', () => ({
  requireMember: async () => ({ user: { id: 'member' }, gym: gym(), link: { joined_at: null } }),
  requireStaff: async () => ({ user: { id: 'owner' }, gym: gym(), role: 'gym_owner' }),
  getProfile: async () => ({ full_name: 'Ada Nwosu' }),
  getGymPrivateSettings: async () => null,
  ADMIN_ROLES: [], MANAGER_ROLES: [],
}));
const withUser = () => Object.assign(db.client, { auth: { getUser: async () => ({ data: { user: null } }) } });
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => withUser() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db.client }));
vi.mock('@/lib/waiver-core', () => ({ getWaiverState: async () => ({ accepted: true }) }));
vi.mock('@/lib/request-origin', () => ({ requestOrigin: async () => null }));
vi.mock('@/lib/renew-core', () => ({ startRenewalCore: async () => ({ ok: true, url: 'https://checkout.paystack.com/x' }) }));
vi.mock('@/components/admin/code-redeem', () => ({ CodeRedeem: () => 'a member’s code' }));
vi.mock('@/lib/actions/join', () => ({ joinAsNew: vi.fn(), joinAsCurrent: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => React.createElement('a', { href }, children) }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/navigation', async (original) => ({ ...await original<typeof import('next/navigation')>(), usePathname: () => '/dashboard/wallet', useRouter: () => ({}) }));

import MemberLayout from '@/app/(member)/layout';
import MemberHome from '@/app/(member)/dashboard/page';
import CheckinPage from '@/app/(member)/checkin/page';
import ClassesPage from '@/app/(member)/classes/page';
import ClassPage from '@/app/(member)/classes/[id]/page';
import ProfilePage from '@/app/(member)/dashboard/profile/page';
import WalletPage from '@/app/(member)/dashboard/wallet/page';
import JoinPage from '@/app/join/[slug]/page';
import DeskPage from '@/app/(admin)/admin/staff-checkin/page';
import NewClassPage from '@/app/(admin)/admin/classes/new/page';
import EditClassPage from '@/app/(admin)/admin/classes/[id]/edit/page';
import { computeOnboarding } from '@/components/admin/onboarding-banner';
import { startRenewal } from '@/lib/actions/renew';
import { welcome } from '@/lib/email/templates/member';
import { membersCan } from '@/lib/entitlements';
import { watNow } from '@/lib/format';

/** The words and links on a page, or where it sends the browser. */
const show = async (page: () => Promise<React.ReactNode>) => {
  try { return renderToStaticMarkup(await page()).replace(/<a [^>]*href="([^"]*)"[^>]*>/g, ' [$1] ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '); }
  catch (e) {
    const to = (e as { digest?: string }).digest?.split(';')[2];
    if (!to) throw e;
    return `→ ${to}`;
  }
};
const query = (q: Record<string, string> = {}) => ({ searchParams: Promise.resolve(q) });
const layout = () => show(() => MemberLayout({ children: 'THE PAGE' }));
const SLOT = 'aaaaaaaa-0000-4000-8000-000000000001';
const slotPage = () => show(() => ClassPage({ params: Promise.resolve({ id: SLOT }) }));
/** A class later today, as a gym that once had Growth still has one. */
const timetable = () => {
  const today = watNow();
  const klass = { id: 'class', gym_id: 'gym', name: 'Spin', instructor: null, max_capacity: 10, duration_minutes: 45 };
  db.tables.classes = [klass];
  db.tables.class_schedules = [{ id: SLOT, gym_id: 'gym', class_id: 'class', day_of_week: today.getUTCDay(), start_time: '23:59:00', end_time: '23:59:30', room: null, is_active: true, classes: klass }];
};

beforeEach(() => {
  vi.stubGlobal('React', React);
  Object.assign(deps, { plan: 'starter', legacy: false });
  db.reset();
  db.functions.member_trainer_time = () => [];
  db.tables.gyms = [gym()];
  db.tables.payments = [{ id: 'pay-1', gym_id: 'gym', member_id: 'member', paystack_reference: 'ref-1', payment_status: 'successful' }];
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a member of a gym on Starter', () => {
  it('reaches the pages for paying, and no tabs that lead nowhere', async () => {
    const page = await layout();
    expect(page).toContain('THE PAGE');
    expect(page.match(/\[(.*?)\]/g)).toEqual(['[/dashboard/wallet]', '[/dashboard/profile]']);
    const profile = await show(() => ProfilePage());
    expect(profile).toContain('[/dashboard/wallet]');
    expect(profile).not.toMatch(/\[\/(checkin|classes)\]/);
  });

  it('lands on the wallet, and after paying on the receipt', async () => {
    expect(await show(() => MemberHome(query()))).toBe('→ /dashboard/wallet');
    expect(await show(() => MemberHome(query({ paid: 'ref-1' })))).toBe('→ /dashboard/wallet/pay-1');
    expect(await show(() => MemberHome(query({ paid: 'someone-else' })))).toBe('→ /dashboard/wallet');
  });

  it('can start a payment', async () => {
    expect(await startRenewal('plan')).toMatchObject({ ok: true });
  });

  it('is sent to the front desk for check-in and classes', async () => {
    expect(await show(() => CheckinPage())).toMatch(/Check in at the front desk .*Flex Gym.*\[\/dashboard\/wallet\]/);
    expect(await show(() => ClassesPage(query()))).toMatch(/Ask about classes at the front desk .*Flex Gym.*\[\/dashboard\/wallet\]/);
  });

  it('hears on the wallet that an automatic payment failed, as they have no home screen', async () => {
    expect(await show(() => WalletPage())).toMatch(/No active membership.*Choose a plan/);
    db.tables.member_subscriptions = [{
      gym_id: 'gym', member_id: 'member', status: 'past_due', auto_debit_enabled: true,
      start_date: '2000-01-01', end_date: '2999-01-01', membership_plans: { name: 'Monthly' },
    }];
    const page = await show(() => WalletPage());
    expect(page).toMatch(/Your automatic payment didn’t go through\..*\[\/dashboard\/renew\] Pay now/);
    expect(page).toMatch(/Ends 1 Jan 2999/);
    expect(page).not.toMatch(/Renews/);
  });

  it('is only promised what the gym has, when joining and in the welcome email', async () => {
    const join = await show(() => JoinPage({ params: Promise.resolve({ slug: 'flex' }), ...query() }));
    const mail = emailText(welcome({ gymName: 'Flex Gym', firstName: 'Ada', dashboardUrl: 'https://flex.gymflow.ng/dashboard', memberCode: 'FLEX01', can: membersCan(gym()) }));
    for (const text of [join, mail]) {
      expect(text).toMatch(/pay|renew/i);
      expect(text).not.toMatch(/check in|book|app\b|FLEX01/i);
    }
  });
});

describe('staff of a gym on Starter', () => {
  it('aren’t asked to finish a step their plan doesn’t have', async () => {
    const { steps, total } = await computeOnboarding('gym');
    expect(steps.map((s) => s.key)).toEqual(['profile', 'branding', 'hours', 'pricing', 'payouts']);
    expect(total).toBe(5);
    expect(await show(() => NewClassPage())).toBe('→ /admin/classes');
  });

  it('check members in by name, without a door code nobody can use', async () => {
    const page = await show(() => DeskPage(query()));
    expect(page).toContain('Growth plan');
    expect(page).not.toMatch(/Print A4 poster|a member’s code/);
  });
});

describe('a gym from before the split, still on Starter', () => {
  beforeEach(() => { deps.legacy = true; db.tables.gyms = [gym()]; });

  it('keeps the member app, and shows an older timetable without a Book button', async () => {
    expect((await layout()).match(/\[(.*?)\]/g)).toEqual(['[/dashboard]', '[/checkin]', '[/classes]', '[/dashboard/wallet]', '[/dashboard/profile]']);
    expect(await show(() => MemberHome(query()))).toContain('See the schedule');
    timetable();
    const list = await show(() => ClassesPage(query()));
    expect(list).toMatch(/To join a class, ask at the Flex Gym front desk\..*Spin/);
    expect(list).not.toMatch(/\bBook\b/);
    expect(await slotPage()).toMatch(/Spin.*To join this class, ask at the Flex Gym front desk\./);
    const mail = emailText(welcome({ gymName: 'Flex Gym', firstName: 'Ada', dashboardUrl: 'https://flex.gymflow.ng/dashboard', memberCode: 'FLEX01', can: membersCan(gym()) }));
    expect(mail).toMatch(/check in/i);
    expect(mail).toContain('FLEX01');
    expect(mail).not.toMatch(/book/i);
  });

  it('can delete a class but not change it', async () => {
    timetable();
    const page = await show(() => EditClassPage({ params: Promise.resolve({ id: SLOT }) }));
    expect(page).toMatch(/Changing a class is part of the Growth plan\..*Delete class/);
    expect(page).not.toContain('Save changes');
  });

  it('isn’t asked for a class it can’t create', async () => {
    expect((await computeOnboarding('gym')).steps.map((s) => s.key)).not.toContain('classes');
  });
});

describe('on Growth nothing changes', () => {
  beforeEach(() => { deps.plan = 'growth'; db.tables.gyms = [gym()]; });

  it('for members', async () => {
    expect((await layout()).match(/\[(.*?)\]/g)).toEqual(['[/dashboard]', '[/checkin]', '[/classes]', '[/dashboard/wallet]', '[/dashboard/profile]']);
    expect(await show(() => MemberHome(query()))).toContain('Ada');
    expect(await show(() => CheckinPage())).not.toContain('front desk');
    expect(await show(() => ProfilePage())).toMatch(/\[\/classes\].*\[\/checkin\]/);
    expect(await show(() => JoinPage({ params: Promise.resolve({ slug: 'flex' }), ...query() }))).toContain('check in, book classes and renew from your phone');
    timetable();
    for (const page of [await show(() => ClassesPage(query())), await slotPage()]) {
      expect(page).toMatch(/Spin.*\bBook\b/);
      expect(page).not.toContain('front desk');
    }
  });

  it('for staff', async () => {
    expect((await computeOnboarding('gym')).steps.map((s) => s.key)).toContain('classes');
    timetable();
    expect(await show(() => EditClassPage({ params: Promise.resolve({ id: SLOT }) }))).toMatch(/Save changes.*Delete class/);
    expect(await show(() => DeskPage(query()))).toMatch(/Print A4 poster.*a member’s code/);
  });
});
