import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asSuperuser, withSession } from './db';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';
import { fmtDate, watDateISO } from '@/lib/format';
import { handleInboundMessage } from '@/lib/whatsapp/router';
import { startWhatsAppCheckout } from '@/lib/whatsapp/payments';
import { QR_WINDOW_SECONDS, signGymQrToken, signRotatingGymQrToken, verifyGymQrToken } from '@/lib/whatsapp/checkin';
import { sendMembershipExpired, sendRenewalReminder } from '@/lib/whatsapp/notify';
import type { WhatsAppGym } from '@/lib/whatsapp/settings';
import type { IncomingWhatsAppMessage } from '@/lib/whatsapp/inbound';

// What one inbound WhatsApp message is allowed to do — run against the real
// migrations-built database, because both defects here live in the gap between
// what the schema already guarantees and what the code reads back from it.
//
//   1. Meta redelivers any batch it did not see acked, and this webhook does its
//      work synchronously (LLM rounds, Paystack init, several Graph sends) before
//      it can ack. The inbound row's unique (wa_message_id, direction) index was
//      built to make that harmless — but the 23505 was thrown away unread, so the
//      redelivery routed again and checked the member back OUT of the building.
//   2. A checkout could be started for a gym the member has no active link at.
//      Fulfilment refuses that permanently (lib/paystack-fulfill.ts: "member is
//      not active in gym"), so the charge settles into the gym's bank and no day
//      is ever added.

const WA_ID = '2348031234567';
const CONTACT_ID = 'f1111111-1111-1111-1111-111111111111';
const QR_SECRET = 'whatsapp-qr-test-secret';

// Every send is skipped (no WHATSAPP_ACCESS_TOKEN in the suite), but logOutbound
// still records the body — which makes the message log the honest way to assert
// what the member was actually told.
async function lastOutboundBody(): Promise<string | null> {
  return asSuperuser(async (c) => {
    const { rows } = await c.query<{ body: string | null }>(
      `select body from public.whatsapp_messages
       where contact_id = $1 and direction = 'outbound' order by created_at desc, id limit 1`,
      [CONTACT_ID],
    );
    return rows[0]?.body ?? null;
  });
}

async function visits(): Promise<{ id: string; checked_out_at: Date | null }[]> {
  return asSuperuser(async (c) => {
    const { rows } = await c.query<{ id: string; checked_out_at: Date | null }>(
      `select id, checked_out_at from public.check_ins where member_id = $1 and gym_id = $2 order by checked_in_at`,
      [IDS.memberA, IDS.gymA],
    );
    return rows;
  });
}

/** Seed the contact the way a Flow sign-in leaves it: linked, and verified. */
async function seedContact(gymId: string): Promise<void> {
  await asSuperuser(async (c) => {
    await c.query(`delete from public.whatsapp_contacts where id = $1 or wa_id = $2`, [CONTACT_ID, WA_ID]);
    await c.query(
      `insert into public.whatsapp_contacts (id, wa_id, profile_id, active_gym_id, verified_at)
       values ($1, $2, $3, $4, now())`,
      [CONTACT_ID, WA_ID, IDS.memberA, gymId],
    );
  });
}

function inbound(over: Partial<IncomingWhatsAppMessage> = {}): IncomingWhatsAppMessage {
  return {
    from: WA_ID,
    phoneNumberId: '1245745388626014',
    messageId: 'wamid.TEST1',
    kind: 'text',
    text: '',
    actionId: null,
    flowResponse: null,
    contactName: 'Ada',
    timestamp: null,
    ...over,
  };
}

// The door-QR message the printed poster puts in the member's compose box.
const qrText = (slug: string, gymId: string) => `CHECKIN ${slug} ${signGymQrToken(gymId)}`;

const gymRow = async (id: string): Promise<WhatsAppGym> =>
  asSuperuser(async (c) => {
    const { rows } = await c.query<WhatsAppGym>(
      `select id, name, slug, member_code, status, phone, subscription_plan, legacy_full_access,
              paystack_subaccount_code
       from public.gyms where id = $1`,
      [id],
    );
    return rows[0];
  });

// Every fetch the code under test attempts, recorded rather than sent. Nothing
// in this suite may reach Paystack — and for the checkout guard, "no request was
// made at all" is the assertion that matters: the refusal has to come BEFORE the
// member is handed a live payment link. A test that needs an answer back from
// Paystack sets `fetchReply` for the duration.
const fetched: string[] = [];
const fetchedBodies: string[] = [];
let fetchReply: (() => unknown) | null = null;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'WHATSAPP_QR_SECRET', 'PAYSTACK_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
  'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID',
];

beforeAll(async () => {
  await seed();
  // The WhatsApp member channel and WhatsApp check-in are Growth features
  // (lib/entitlements.ts: whatsapp_reminders, qr_checkin), and seed() creates
  // gyms on the default Starter plan with legacy_full_access=false. These
  // tests are about redelivery, routing and checkout mechanics — not about
  // entitlement — so put both gyms on the plan that actually has the channel.
  // Without this every check-in below is (correctly) refused before it starts.
  await asSuperuser((c) => c.query(
    `update public.gyms set subscription_plan = 'growth' where id = any($1::uuid[])`,
    [[IDS.gymA, IDS.gymB]],
  ));
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.WHATSAPP_QR_SECRET = QR_SECRET;
  // Set, so the "payments aren't configured" guard cannot be what makes a
  // checkout test pass.
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_not_a_real_key';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetched.push(String(input));
    fetchedBodies.push(typeof init?.body === 'string' ? init.body : '');
    if (!fetchReply) throw new Error('network disabled in tests');
    return { ok: true, status: 200, json: async () => fetchReply?.() } as Response;
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // The whatsapp tables are outside seed()'s reset list; leaving rows behind
  // would follow this file into whatever runs next.
  await asSuperuser(async (c) => {
    await c.query(`delete from public.whatsapp_payment_intents where contact_id = $1`, [CONTACT_ID]);
    await c.query(`delete from public.whatsapp_contacts where id = $1`, [CONTACT_ID]);
  });
});

beforeEach(() => { fetched.length = 0; fetchReply = null; });

describe('a redelivered inbound message', () => {
  beforeEach(async () => {
    await seedContact(IDS.gymA);
    await asSuperuser((c) => c.query(`delete from public.check_ins where member_id = $1`, [IDS.memberA]));
  });

  it('checks the member in once, however many times Meta delivers it', async () => {
    const msg = inbound({ text: qrText('gym-a', IDS.gymA), messageId: 'wamid.QR-REPLAY' });

    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, msg));
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, msg));

    // One visit, still open. The second delivery used to find that open visit
    // and close it — checking the member out while they were standing inside.
    const rows = await visits();
    expect(rows).toHaveLength(1);
    expect(rows[0].checked_out_at).toBeNull();
    expect(await lastOutboundBody()).toContain('Checked in at *Gym A*');
  });

  it('is recognised by message id, not by the action looking idempotent', async () => {
    // The control for the test above: a genuinely NEW message from the same
    // member at the same door does toggle them out, so the guard above is the
    // wamid and not check-in being a no-op.
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound({ text: qrText('gym-a', IDS.gymA), messageId: 'wamid.QR-1' })));
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound({ text: qrText('gym-a', IDS.gymA), messageId: 'wamid.QR-2' })));

    const rows = await visits();
    expect(rows).toHaveLength(1);
    expect(rows[0].checked_out_at).not.toBeNull();
    expect(await lastOutboundBody()).toContain('Checked out of *Gym A*');
  });

  it('logs the duplicate exactly once, and only for the inbound direction', async () => {
    const msg = inbound({ text: 'menu', messageId: 'wamid.MENU-REPLAY' });
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, msg));
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, msg));

    const counts = await asSuperuser(async (c) => {
      const { rows } = await c.query<{ direction: string; n: string }>(
        `select direction, count(*) n from public.whatsapp_messages
         where contact_id = $1 group by direction`,
        [CONTACT_ID],
      );
      return Object.fromEntries(rows.map((r) => [r.direction, Number(r.n)]));
    });
    expect(counts.inbound).toBe(1);
    // And the reply was sent once: the duplicate never reached the router.
    expect(counts.outbound).toBe(1);
  });

  it('still routes a message Meta sent no id for', async () => {
    // The unique index is partial (wa_message_id is not null), so an id-less
    // delivery can never collide — and dropping real traffic would be a worse
    // failure than answering it twice.
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound({ text: qrText('gym-a', IDS.gymA), messageId: null })));
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound({ text: qrText('gym-a', IDS.gymA), messageId: null })));

    const rows = await visits();
    expect(rows).toHaveLength(1);
    expect(rows[0].checked_out_at).not.toBeNull();
  });
});

describe('paying from WhatsApp for a gym you are not a member of', () => {
  // The reachable path: a member of gym A types gym B's member code (or scans
  // its door QR). resolveGym switches active_gym_id with no re-auth, verified_at
  // came over from gym A, and gym B's package list is one tap away.
  beforeEach(async () => { await seedContact(IDS.gymB); });

  it('is refused before Paystack is ever asked for a link', async () => {
    await asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound({
      kind: 'list', text: 'Monthly B', actionId: `plan:${IDS.planB}:solo`, messageId: 'wamid.PLAN-B',
    })));

    const body = await lastOutboundBody();
    expect(body).toContain('not a member at Gym B');
    // What the member is told has to be something they can act on.
    expect(body).toContain('front desk');
    expect(fetched).toEqual([]);

    const intents = await asSuperuser(async (c) => {
      const { rows } = await c.query(`select id from public.whatsapp_payment_intents where contact_id = $1`, [CONTACT_ID]);
      return rows.length;
    });
    expect(intents).toBe(0);
  });

  it('refuses a suspended member at their own gym, and says so', async () => {
    await asSuperuser((c) => c.query(
      `update public.gym_member_links set is_active = false where user_id = $1 and gym_id = $2`,
      [IDS.memberA, IDS.gymA],
    ));
    try {
      const gym = await gymRow(IDS.gymA);
      const res = await asSuperuser((c) => startWhatsAppCheckout(pgrest(c) as never, {
        gym, contactId: CONTACT_ID, memberId: IDS.memberA, memberEmail: 'memberA@example.com', planId: IDS.planA,
      }));
      expect(res).toEqual({ ok: false, error: expect.stringContaining('suspended') });
      expect(fetched).toEqual([]);
    } finally {
      await asSuperuser((c) => c.query(
        `update public.gym_member_links set is_active = true where user_id = $1 and gym_id = $2`,
        [IDS.memberA, IDS.gymA],
      ));
    }
  });

  it('has nowhere else to reach Paystack from', () => {
    // The gate is in startWhatsAppCheckout rather than in checkoutReply because
    // a second entry point is exactly how the hole would come back: this channel
    // gets ONE door to Paystack, and the eligibility read stands in front of it.
    const dir = resolve(__dirname, '..', 'lib', 'whatsapp');
    for (const file of readdirSync(dir)) {
      const src = readFileSync(resolve(dir, file), 'utf8');
      if (file === 'payments.ts') {
        const door = src.indexOf('openGymCheckout({');
        expect(door).toBeGreaterThan(0);
        expect(src.indexOf("from('gym_member_links')")).toBeLessThan(door);
      } else {
        expect(src, `${file} must go through startWhatsAppCheckout`).not.toContain('openGymCheckout');
      }
      expect(src, `${file} must go through startWhatsAppCheckout`).not.toContain('initTransaction');
    }
  });

  it('still lets an actively linked member through to Paystack', async () => {
    // The guard has to be the same question fulfilment asks, not a blanket
    // refusal: a member at their own gym must still reach checkout.
    const gym = await gymRow(IDS.gymA);
    const res = await asSuperuser((c) => startWhatsAppCheckout(pgrest(c) as never, {
      gym, contactId: CONTACT_ID, memberId: IDS.memberA, memberEmail: 'memberA@example.com', planId: IDS.planA,
    }));
    expect(fetched).toEqual([expect.stringContaining('/transaction/initialize')]);
    // The stubbed fetch fails, so the outcome is the generic init failure — the
    // point is only that the member got past the eligibility gate.
    expect(res.ok).toBe(false);
  });
});

describe('the page Paystack sends the member back to', () => {
  // The far end of the same checkout. fulfillCharge refuses a member who is not
  // actively linked to the gym — the state above — and this page used to render
  // "Your membership is updated." regardless, so the one member whose payment
  // did NOT land was the one told most confidently that it had.
  //
  // Rendered for real: a server component is just an async function, and the
  // element tree it returns carries the copy. fulfilment is failed here the way
  // an infrastructure failure would fail it (no service-role key), because the
  // eligibility refusal itself needs a database this page cannot be pointed at.
  const verified = () => ({
    status: true,
    data: {
      status: 'success', reference: 'wa-ref-1', amount: 1_000_000, currency: 'NGN', channel: 'card',
      metadata: {
        kind: 'membership_renewal', member_id: IDS.memberA, gym_id: IDS.gymA, plan_id: IDS.planA,
        expected_amount_kobo: 1_000_000, duration_months: 1, source: 'whatsapp',
      },
    },
  });

  const render = async () => {
    const page = (await import('@/app/pay/whatsapp/callback/page')).default;
    return textOf(await page({ searchParams: Promise.resolve({ reference: 'wa-ref-1' }) }));
  };

  it('does not tell a member their membership is updated when it is not', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    fetchReply = verified;
    const text = await render();

    expect(text).not.toContain('Your membership is updated');
    expect(text).toContain('Payment received');
    expect(text).toContain('received your payment');
    // Honest in the other direction too — the charge did happen, so the page may
    // not report a failure — and the reference is what the gym needs to find it.
    expect(text).not.toContain('Payment not completed');
    expect(text).toContain('wa-ref-1');
  });

  it('still calls an uncharged transaction what it is', async () => {
    fetchReply = () => ({ status: true, data: { status: 'abandoned', reference: 'wa-ref-1', amount: 0, metadata: {} } });
    const text = await render();
    expect(text).toContain('Payment not completed');
    expect(text).toContain('you weren’t charged');
  });
});

/** The text a rendered server component would put on the page. */
function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  const props = (node as { props?: { children?: unknown } }).props;
  return props ? textOf(props.children) : '';
}

// ── The PostgREST façade ───────────────────────────────────────────────────
// Same device as test/member-sub-extend.test.ts, widened to the router's reads
// and writes: a supabase-js-shaped builder that runs every call as SQL against
// gymflow_test. Nothing here fakes Postgres — the unique indexes, the check-in
// triggers and RLS-exempt service-role access are all the real ones — it only
// stands in for the HTTP layer this suite has no server for.
//
// The column list is deliberately ignored (`select *`): PostgREST's embed
// syntax ("membership_plans(name)") has no SQL equivalent worth writing here,
// and every assertion in this file reads rows back through pg directly.
// ── Audit fixes (2026-12) ────────────────────────────────────────────────────

const MEMBER_PHONE = '08031234567'; // WA_ID in local form
const send = (over: Partial<IncomingWhatsAppMessage>) =>
  asSuperuser((c) => handleInboundMessage(pgrest(c) as never, inbound(over)));
const contactRow = () => asSuperuser(async (c) => {
  const { rows } = await c.query(`select * from public.whatsapp_contacts where wa_id = $1`, [WA_ID]);
  return rows[0] ?? null;
});
const setMemberPhone = (phone: string | null) =>
  asSuperuser((c) => c.query(`update public.profiles set phone = $1 where id = $2`, [phone, IDS.memberA]));
const setWaSettings = (gymId: string, cols: Record<string, unknown>) => asSuperuser(async (c) => {
  await c.query(`insert into public.gym_whatsapp_settings (gym_id) values ($1) on conflict (gym_id) do nothing`, [gymId]);
  for (const [k, v] of Object.entries(cols)) {
    await c.query(`update public.gym_whatsapp_settings set ${k} = $1 where gym_id = $2`, [v, gymId]);
  }
});
const outboundBodies = () => asSuperuser(async (c) => {
  const { rows } = await c.query<{ body: string | null }>(
    `select body from public.whatsapp_messages where contact_id = (select id from public.whatsapp_contacts where wa_id = $1)
     and direction = 'outbound' order by created_at, id`,
    [WA_ID],
  );
  return rows.map((r) => r.body ?? '');
});

describe('audit fixes', () => {
  beforeEach(async () => {
    await asSuperuser((c) => c.query(`delete from public.check_ins where member_id = $1`, [IDS.memberA]));
    await asSuperuser((c) => c.query(`delete from public.gym_whatsapp_settings where gym_id = any($1::uuid[])`, [[IDS.gymA, IDS.gymB]]));
  });
  afterEach(async () => {
    await setMemberPhone(null);
    await asSuperuser((c) => c.query(`delete from public.gym_whatsapp_settings where gym_id = any($1::uuid[])`, [[IDS.gymA, IDS.gymB]]));
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  });

  it('sends the renewal template with a payload on each quick-reply button', async () => {
    await seedContact(IDS.gymA); // never messaged in: outside the window → template
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1245745388626014';
    fetchReply = () => ({ messages: [{ id: 'wamid.OUT-1' }] });

    const res = await asSuperuser((c) => sendRenewalReminder(pgrest(c) as never, {
      memberId: IDS.memberA, memberPhone: null, memberFirstName: 'Ada',
      gymId: IDS.gymA, endDate: '2026-12-20', daysLeft: 3,
    }));
    expect(res.sent).toBe(true);

    const sent = JSON.parse(fetchedBodies.at(-1)!);
    // Without these, tapping "Renew now" on the reminder sent back bare text
    // that nothing routed.
    expect(sent.template.components).toContainEqual(
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'menu:renew' }] },
    );
    expect(sent.template.components).toContainEqual(
      { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: 'menu:status' }] },
    );
    // The date reads like a date, not an ISO string.
    expect(fetchedBodies.at(-1)).not.toContain('2026-12-20');
  });

  it('sends the expired template with a renew payload and a readable date', async () => {
    await seedContact(IDS.gymA); // never messaged in: outside the window → template
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1245745388626014';
    fetchReply = () => ({ messages: [{ id: 'wamid.OUT-EXP' }] });

    const res = await asSuperuser((c) => sendMembershipExpired(pgrest(c) as never, {
      memberId: IDS.memberA, memberPhone: null, memberFirstName: 'Ada',
      gymId: IDS.gymA, endDate: '2026-12-11',
    }));
    expect(res.sent).toBe(true);

    const sent = JSON.parse(fetchedBodies.at(-1)!);
    expect(sent.template.name).toBe('gymflow_membership_expired');
    expect(sent.template.components).toContainEqual(
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: 'menu:renew' }] },
    );
    expect(fetchedBodies.at(-1)).not.toContain('2026-12-11');
  });

  it('routes the bare button text of an older reminder like the button', async () => {
    await seedContact(IDS.gymA);
    await send({ kind: 'button', text: 'Renew now', messageId: 'wamid.AF-RENEW' });
    expect((await lastOutboundBody()) ?? '').toMatch(/package/i);
  });

  it('keeps a number signed out after "Sign out", instead of re-linking it by phone', async () => {
    await setMemberPhone(MEMBER_PHONE);
    await seedContact(IDS.gymA);
    await send({ kind: 'button', text: 'Sign out', actionId: 'auth:signout', messageId: 'wamid.AF-OUT-1' });
    await send({ text: 'menu', messageId: 'wamid.AF-OUT-2' });

    const row = await contactRow();
    expect(row.profile_id).toBeNull();
    expect(row.autolink_blocked_profile_id).toBe(IDS.memberA);

    // And the member's reminders no longer go to the number that disowned them.
    const res = await asSuperuser((c) => sendRenewalReminder(pgrest(c) as never, {
      memberId: IDS.memberA, memberPhone: MEMBER_PHONE, memberFirstName: 'Ada',
      gymId: IDS.gymA, endDate: '2026-12-20', daysLeft: 3,
    }));
    expect(res).toEqual({ sent: false, skipped: 'no whatsapp contact' });
  });

  it('asks a phone-matched (unverified) contact to sign in before giving a door code', async () => {
    await asSuperuser((c) => c.query(`delete from public.whatsapp_contacts where wa_id = $1`, [WA_ID]));
    await setMemberPhone(MEMBER_PHONE);
    await send({ text: 'code', messageId: 'wamid.AF-CODE' });

    const row = await contactRow();
    expect(row.profile_id).toBe(IDS.memberA); // recognised…
    expect(row.verified_at).toBeNull(); // …not proven
    const bodies = await outboundBodies();
    expect(bodies.at(-1)).toMatch(/sign in/i);
    expect(bodies.join('\n')).not.toMatch(/check-in code is/i);
  });

  it('does not check in a phone-matched contact from a door scan, and remembers the scan', async () => {
    await asSuperuser((c) => c.query(`delete from public.whatsapp_contacts where wa_id = $1`, [WA_ID]));
    await setMemberPhone(MEMBER_PHONE);
    await send({ text: qrText('gym-a', IDS.gymA), messageId: 'wamid.AF-QR-UNV' });

    expect(await visits()).toHaveLength(0);
    const row = await contactRow();
    expect(row.state.pending).toBe('qr_checkin');
    expect(row.state.pending_gym_id).toBe(IDS.gymA);
  });

  it('refuses the printed QR once a gym uses the live one, and accepts the live one', async () => {
    await seedContact(IDS.gymA);
    await setWaSettings(IDS.gymA, { qr_rotating: true });

    await send({ text: qrText('gym-a', IDS.gymA), messageId: 'wamid.AF-STATIC' });
    expect(await visits()).toHaveLength(0);
    expect(await lastOutboundBody()).toMatch(/expired/i);

    await send({ text: `CHECKIN gym-a ${signRotatingGymQrToken(IDS.gymA)}`, messageId: 'wamid.AF-LIVE' });
    expect(await visits()).toHaveLength(1);
  });

  it('accepts a live token for one window after it rotates, and no longer', () => {
    const t0 = Date.UTC(2026, 11, 12, 10, 0, 0);
    const token = signRotatingGymQrToken(IDS.gymA, t0)!;
    const win = QR_WINDOW_SECONDS * 1000;
    expect(verifyGymQrToken(IDS.gymA, token, { allowStatic: false, nowMs: t0 + win })).toBe(true);
    expect(verifyGymQrToken(IDS.gymA, token, { allowStatic: false, nowMs: t0 + 2 * win })).toBe(false);
    expect(verifyGymQrToken(IDS.gymB, token, { nowMs: t0 })).toBe(false);
    expect(verifyGymQrToken(IDS.gymA, signGymQrToken(IDS.gymA)!, { allowStatic: false })).toBe(false);
  });

  it('does not treat a typed keyword as a gym code', async () => {
    const original = await asSuperuser(async (c) =>
      (await c.query<{ member_code: string }>(`select member_code from public.gyms where id = $1`, [IDS.gymB])).rows[0].member_code);
    await asSuperuser((c) => c.query(`update public.gyms set member_code = 'PLAN' where id = $1`, [IDS.gymB]));
    try {
      await seedContact(IDS.gymA);
      await send({ text: 'plan', messageId: 'wamid.AF-PLAN' });
      expect((await contactRow()).active_gym_id).toBe(IDS.gymA);
    } finally {
      await asSuperuser((c) => c.query(`update public.gyms set member_code = $1 where id = $2`, [original, IDS.gymB]));
    }
  });

  it('pages a long package list instead of cutting it at 10', async () => {
    const extra = Array.from({ length: 11 }, (_, i) => `a0000000-0000-4000-8000-0000000000${String(i + 10)}`);
    await asSuperuser(async (c) => {
      for (const [i, id] of extra.entries()) {
        await c.query(
          `insert into public.membership_plans (id, gym_id, name, duration_months, price) values ($1, $2, $3, 1, $4)`,
          [id, IDS.gymA, `Plan ${i + 1}`, 20000 + i * 1000],
        );
      }
    });
    try {
      await seedContact(IDS.gymA);
      // The "More packages" row is a list reply carrying the next offset.
      await send({ kind: 'list', text: 'More packages', actionId: 'plans:9', messageId: 'wamid.AF-PLANS-2' });
      expect(await lastOutboundBody()).toBe('More packages:');
    } finally {
      await asSuperuser((c) => c.query(`delete from public.membership_plans where id = any($1::uuid[])`, [extra]));
    }
  });

  it('logs the message that switches gym under the gym it switched to', async () => {
    const codeB = await asSuperuser(async (c) =>
      (await c.query<{ member_code: string }>(`select member_code from public.gyms where id = $1`, [IDS.gymB])).rows[0].member_code);
    await seedContact(IDS.gymA);
    await send({ text: codeB, messageId: 'wamid.AF-SWITCH' });

    expect((await contactRow()).active_gym_id).toBe(IDS.gymB);
    // It used to stay under Gym A: Gym B's inbox never saw the message that
    // opened the conversation, and Gym A's showed a member typing another
    // gym's code.
    const gymOfRow = await asSuperuser(async (c) =>
      (await c.query<{ gym_id: string | null }>(
        `select gym_id from public.whatsapp_messages where wa_message_id = $1 and direction = 'inbound'`, ['wamid.AF-SWITCH'],
      )).rows[0]?.gym_id);
    expect(gymOfRow).toBe(IDS.gymB);
  });

  it('records the gym in the contact–gym link and sends its welcome message once', async () => {
    await seedContact(IDS.gymA);
    await setWaSettings(IDS.gymA, { welcome_message: 'Welcome to Gym A on WhatsApp!' });

    await send({ text: 'menu', messageId: 'wamid.AF-WELCOME-1' });
    await send({ text: 'menu', messageId: 'wamid.AF-WELCOME-2' });

    const welcomes = (await outboundBodies()).filter((b) => b === 'Welcome to Gym A on WhatsApp!');
    expect(welcomes).toHaveLength(1);
    const links = await asSuperuser(async (c) =>
      (await c.query(`select gym_id from public.whatsapp_contact_gyms where contact_id = $1`, [CONTACT_ID])).rows);
    expect(links.map((r) => r.gym_id)).toEqual([IDS.gymA]);
  });
});

function pgrest(client: PoolClient) {
  return {
    /** Functions check who is asking, so these run as the server does. */
    rpc: (name: string, args: Record<string, unknown>) =>
      withSession({ role: 'service_role', commit: true }, async (c) => pgSupabase(c).rpc(name, args)),
    from(table: string) {
      const where: string[] = [];
      const params: unknown[] = [];
      let tail = '';
      let sets = '';
      let mode: 'select' | 'insert' | 'update' = 'select';
      let cols: string[] = [];
      let conflict = '';

      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };

      const run = async () => {
        const filter = where.length ? ` where ${where.join(' and ')}` : '';
        if (mode === 'insert') {
          return client.query(
            `insert into public.${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})${conflict} returning *`,
            params,
          );
        }
        if (mode === 'update') return client.query(`update public.${table} set ${sets}${filter} returning *`, params);
        return client.query(`select * from public.${table}${filter}${tail}`, params);
      };

      const settle = async () => {
        try {
          const { rows, fields } = await run();
          // PostgREST returns a `date` column as 'YYYY-MM-DD'; node-pg parses it
          // into a Date. The code under test compares those strings, so hand
          // them back in the shape production does.
          const dateCols = (fields ?? []).filter((f) => f.dataTypeID === 1082).map((f) => f.name);
          const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          for (const row of rows as Record<string, unknown>[]) {
            for (const col of dateCols) if (row[col] instanceof Date) row[col] = iso(row[col] as Date);
          }
          return { data: rows, error: null };
        } catch (e) {
          return { data: null, error: e as { code?: string; message: string } };
        }
      };

      const b = {
        select: () => b,
        insert(row: Record<string, unknown>) {
          mode = 'insert';
          cols = Object.keys(row);
          for (const v of Object.values(row)) p(v);
          return b;
        },
        /** supabase-js upsert: `on conflict … do nothing` or `do update`. */
        upsert(row: Record<string, unknown>, o: { onConflict: string; ignoreDuplicates?: boolean }) {
          mode = 'insert';
          cols = Object.keys(row);
          for (const v of Object.values(row)) p(v);
          conflict = o.ignoreDuplicates
            ? ` on conflict (${o.onConflict}) do nothing`
            : ` on conflict (${o.onConflict}) do update set ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`;
          return b;
        },
        update(patch: Record<string, unknown>) {
          mode = 'update';
          sets = Object.keys(patch).map((c) => `${c} = ${p(patch[c])}`).join(', ');
          return b;
        },
        eq(col: string, v: unknown) { where.push(`${col} = ${p(v)}`); return b; },
        in(col: string, vs: readonly unknown[]) { where.push(`${col} = any(${p([...vs])})`); return b; },
        is(col: string, v: null) { where.push(`${col} is ${v === null ? 'null' : String(v)}`); return b; },
        gte(col: string, v: unknown) { where.push(`${col} >= ${p(v)}`); return b; },
        lt(col: string, v: unknown) { where.push(`${col} < ${p(v)}`); return b; },
        /** Only the `(a,b)` / `("a","b")` shape the app actually sends. */
        not(col: string, op: string, v: string) {
          if (op !== 'in') throw new Error(`pgrest façade: unsupported not(${op})`);
          const list = v.replace(/^\(|\)$/g, '').split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
          where.push(`${col} <> all(${p(list)})`);
          return b;
        },
        /** PostgREST's `or=(a.eq.1,b.eq.2)`, in the one form this code uses. */
        or(expr: string) {
          const parts = expr.split(',').map((clause) => {
            const [col, op, ...rest] = clause.split('.');
            if (op !== 'eq') throw new Error(`pgrest façade: unsupported or(${op})`);
            return `${col} = ${p(rest.join('.'))}`;
          });
          where.push(`(${parts.join(' or ')})`);
          return b;
        },
        order(col: string, o: { ascending: boolean }) { tail += ` order by ${col} ${o.ascending ? 'asc' : 'desc'}`; return b; },
        limit(n: number) { tail += ` limit ${n}`; return b; },
        async maybeSingle() {
          const { data, error } = await settle();
          return { data: data?.[0] ?? null, error };
        },
        async single() {
          const { data, error } = await settle();
          return { data: data?.[0] ?? null, error: error ?? (data?.length ? null : { message: 'no rows' }) };
        },
        // Awaiting the builder without a terminal is how supabase-js runs a
        // multi-row query (and every write that ignores its return).
        then<T>(resolve: (v: { data: unknown[] | null; error: unknown }) => T) { return settle().then(resolve); },
      };
      return b;
    },
  };
}

describe('conversation upgrades', () => {
  const expireMembership = (expired: boolean) => asSuperuser((c) => c.query(
    expired
      ? `update public.member_subscriptions set start_date = now() - interval '32 days', end_date = now() - interval '2 days' where member_id = $1 and gym_id = $2`
      : `update public.member_subscriptions set status = 'active', start_date = now(), end_date = now() + interval '30 days' where member_id = $1 and gym_id = $2`,
    [IDS.memberA, IDS.gymA],
  ));
  /** A number that has named its gym but not signed in — someone still deciding. */
  const seedProspect = () => asSuperuser(async (c) => {
    await c.query(`delete from public.whatsapp_contacts where id = $1 or wa_id = $2`, [CONTACT_ID, WA_ID]);
    await c.query(
      `insert into public.whatsapp_contacts (id, wa_id, active_gym_id) values ($1, $2, $3)`,
      [CONTACT_ID, WA_ID, IDS.gymA],
    );
  });

  beforeEach(async () => {
    await setMemberPhone(null);
    await asSuperuser((c) => c.query(`delete from public.check_ins where member_id = $1`, [IDS.memberA]));
  });
  afterEach(async () => {
    await expireMembership(false);
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  });

  it('answers "thanks" with a sign-off, not the whole menu again', async () => {
    await seedContact(IDS.gymA);
    await send({ text: 'Thanks', messageId: 'wamid.UP-THANKS' });
    const body = (await lastOutboundBody()) ?? '';
    expect(body).toMatch(/welcome/i);
    expect(body).not.toMatch(/What would you like to do/i);
  });

  it('tells a lapsed member before they walk to the door, and offers the renewal', async () => {
    await seedContact(IDS.gymA);
    await expireMembership(true);
    await send({ kind: 'list', text: 'Check in', actionId: 'menu:checkin', messageId: 'wamid.UP-LAPSED' });
    const body = (await lastOutboundBody()) ?? '';
    expect(body).toMatch(/expired on/i);
    expect(body).not.toMatch(/scanning the QR/i);
  });

  it('calls a paused membership paused, not expired', async () => {
    await seedContact(IDS.gymA);
    await asSuperuser((c) => c.query(
      `update public.member_subscriptions set status = 'paused' where member_id = $1 and gym_id = $2`, [IDS.memberA, IDS.gymA],
    ));
    await send({ kind: 'list', text: 'Check in', actionId: 'menu:checkin', messageId: 'wamid.UP-PAUSED-1' });
    expect((await lastOutboundBody()) ?? '').toMatch(/on hold/i);
    await send({ text: 'status', messageId: 'wamid.UP-PAUSED-2' });
    const body = (await lastOutboundBody()) ?? '';
    expect(body).toMatch(/on hold/i);
    expect(body).not.toMatch(/expired/i);
  });

  describe('and a freeze', () => {
    const day = (offset: number) => watDateISO(new Date(Date.now() + offset * 86_400_000));
    const given = (columns: string) => asSuperuser((c) => c.query(
      `update public.member_subscriptions set ${columns} where member_id = $1 and gym_id = $2`, [IDS.memberA, IDS.gymA],
    ));
    const answer = async (message: Partial<IncomingWhatsAppMessage>) => {
      await send({ ...message, messageId: `wamid.UP-FREEZE-${++sent}` });
      return (await lastOutboundBody()) ?? '';
    };
    const checkIn = { kind: 'list' as const, text: 'Check in', actionId: 'menu:checkin' };
    let sent = 0;

    beforeEach(() => seedContact(IDS.gymA));
    afterEach(() => given('pause_start = null, pause_end = null, paused_at = null'));

    // Once its last day went by during the freeze, it was called expired.
    it('is on hold until the day they are back, even past the membership’s last day', async () => {
      await given(`status = 'paused', start_date = '${day(-40)}', end_date = '${day(-1)}', pause_start = '${day(-10)}', pause_end = '${day(5)}'`);
      for (const body of [await answer({ text: 'status' }), await answer(checkIn), await answer({ text: qrText('gym-a', IDS.gymA) })]) {
        expect(body).toContain(`membership is on hold until ${fmtDate(day(5))}`);
        expect(body).toMatch(/come back sooner/);
        expect(body).not.toMatch(/expired|renew/i);
      }
      expect(await visits()).toEqual([]);
    });

    it.each([
      ['asked for', `status = 'pause_requested', pause_start = '${day(-1)}', pause_end = '${day(9)}'`, 'You can train as usual while the gym decides.'],
      ['booked', `pause_start = '${day(3)}', pause_end = '${day(9)}'`, `Your freeze runs from ${fmtDate(day(3))} until ${fmtDate(day(9))}. You can train as usual until it starts.`],
    ])('that is only %s stops nobody', async (_how, columns, line) => {
      await given(columns);
      const status = await answer({ text: 'status' });
      expect(status).toMatch(/Active/);
      expect(status).toContain(line);
      expect(await answer(checkIn)).toMatch(/scanning the QR/i);
      await answer({ text: qrText('gym-a', IDS.gymA) });
      expect(await visits()).toHaveLength(1);
    });
  });

  it('says who trains a member who paid for a private trainer', async () => {
    await seedContact(IDS.gymA);
    const status = async (messageId: string) => {
      await send({ text: 'status', messageId });
      return (await lastOutboundBody()) ?? '';
    };
    expect(await status('wamid.UP-TRAINER-1')).not.toContain('trainer');
    const last = await asSuperuser(async (c) => (await c.query(
      `with paid as (
         insert into public.payments (gym_id, member_id, plan_id, amount, payment_status)
         values ($1, $2, $3, 15000, 'successful') returning id)
       insert into public.payment_coverage_allocations
         (payment_id, gym_id, member_id, subscription_id, coverage_start, coverage_end, amount_kobo, original_start, original_end, with_trainer)
       select paid.id, $1, $2, s.id, s.start_date, s.end_date, 1500000, s.start_date, s.end_date, true
         from paid, public.member_subscriptions s where s.member_id = $2 and s.gym_id = $1
       returning coverage_end::text`, [IDS.gymA, IDS.memberA, IDS.planA])).rows[0].coverage_end as string);
    try {
      expect(await status('wamid.UP-TRAINER-2')).toContain(`Private trainer: Your gym is choosing one · until ${fmtDate(last)}`);
    } finally {
      await asSuperuser((c) => c.query('delete from public.payment_coverage_allocations'));
    }
  });

  it('still offers the door to a member in good standing', async () => {
    await seedContact(IDS.gymA);
    await send({ kind: 'list', text: 'Check in', actionId: 'menu:checkin', messageId: 'wamid.UP-OK' });
    expect((await lastOutboundBody()) ?? '').toMatch(/scanning the QR/i);
  });

  it('shows packages and prices to someone who has not signed in yet', async () => {
    await seedProspect();
    await send({ text: 'prices', messageId: 'wamid.UP-PRICES' });
    expect((await lastOutboundBody()) ?? '').toMatch(/Here’s what Gym A offers/);

    // Picking one asks for an account — and never reaches Paystack.
    await send({ kind: 'list', text: 'Monthly A', actionId: `plan:${IDS.planA}`, messageId: 'wamid.UP-PICK' });
    expect((await lastOutboundBody()) ?? '').toMatch(/Create your Gym A account/);
    expect(fetched.filter((u) => u.includes('paystack'))).toEqual([]);
  });

  it('answers a screenshot with where proof of payment goes, and a voice note with "please type"', async () => {
    await seedContact(IDS.gymA);
    await send({ kind: 'other', mediaType: 'image', messageId: 'wamid.UP-IMG' });
    expect((await lastOutboundBody()) ?? '').toMatch(/proof of a payment/i);
    await send({ kind: 'other', mediaType: 'audio', messageId: 'wamid.UP-AUDIO' });
    expect((await lastOutboundBody()) ?? '').toMatch(/voice notes/i);
  });

  it('sends the menu as grouped sections within WhatsApp’s 10-row limit', async () => {
    await seedContact(IDS.gymA);
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1245745388626014';
    const stub = globalThis.fetch;
    const bodies: string[] = [];
    try {
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        return { ok: true, status: 200, text: async () => '', json: async () => ({ messages: [{ id: 'wamid.M' }] }) } as Response;
      }) as typeof fetch;
      await send({ text: 'menu', messageId: 'wamid.UP-MENU' });
    } finally {
      globalThis.fetch = stub;
    }
    const list = bodies.map((b) => JSON.parse(b)).find((b) => b.interactive?.type === 'list');
    const sections = list.interactive.action.sections as { title: string; rows: unknown[] }[];
    expect(sections.map((sec) => sec.title)).toEqual(['At the gym', 'Membership', 'More']);
    expect(sections.flatMap((sec) => sec.rows).length).toBeLessThanOrEqual(10);
    expect(list.interactive.body.text).toMatch(/^Hi\b/);
  });

  it('retries a send once when Meta answers with a temporary failure, and not on a rejection', async () => {
    const { sendWhatsAppText } = await import('@/lib/whatsapp/cloud-api');
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1245745388626014';
    const stub = globalThis.fetch;
    try {
      const statuses = [503, 200];
      let calls = 0;
      globalThis.fetch = (async () => {
        const status = statuses[calls++] ?? 200;
        return { ok: status === 200, status, text: async () => 'busy', json: async () => ({ messages: [{ id: 'wamid.OUT' }] }) } as Response;
      }) as typeof fetch;
      expect(await sendWhatsAppText({ to: WA_ID, body: 'hello' })).toEqual({ ok: true, messageId: 'wamid.OUT' });
      expect(calls).toBe(2);

      calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return { ok: false, status: 400, text: async () => 'bad recipient', json: async () => ({}) } as Response;
      }) as typeof fetch;
      const res = await sendWhatsAppText({ to: WA_ID, body: 'hello' });
      expect(res.ok).toBe(false);
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = stub;
    }
  });
});
