import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { loadAll } from '@/lib/load';
import { readBoundedPages, type PageResult } from '@/lib/paged-query';
import { secretsConfigured } from '@/lib/crypto/secret-box';
import { WhatsAppConsole, type GymChannelRow } from './whatsapp-client';

export const metadata = { title: 'WhatsApp channel' };

// The channel's server-side dependencies. Same booleans the gym-facing tab
// shows (app/(admin)/admin/whatsapp/page.tsx), except here they are the whole
// platform's status — one Meta number fronts every tenant, so a missing token
// is not one gym's problem, it is everyone's.
function envStatus() {
  return {
    WHATSAPP_ACCESS_TOKEN: Boolean(process.env.WHATSAPP_ACCESS_TOKEN),
    WHATSAPP_PHONE_NUMBER_ID: Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID),
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: Boolean(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN),
    META_APP_SECRET: Boolean(process.env.META_APP_SECRET),
    WHATSAPP_FLOW_ID: Boolean(process.env.WHATSAPP_FLOW_ID),
    WHATSAPP_FLOW_PRIVATE_KEY: Boolean(process.env.WHATSAPP_FLOW_PRIVATE_KEY),
    // secretsConfigured() also checks the value decodes to 32 bytes rather than
    // merely being present — a stricter, more honest check than Boolean().
    SECRETS_ENCRYPTION_KEY: secretsConfigured(),
  };
}

// The most rows of one kind this page tallies. A plain read stops at 1,000
// without saying so, and every number here would have been quietly too low.
const MOST_ROWS = 20_000;
const everyRow = <Row,>(page: (from: number, to: number) => PromiseLike<PageResult<Row>>) => readBoundedPages<Row>(page, MOST_ROWS);

export default async function SuperWhatsApp() {
  await requirePlatformAdmin();

  // Service-role throughout: every query here is deliberately cross-tenant, and
  // the RLS-scoped client would return one gym's worth of rows (or none, since
  // a platform admin is not staff at any gym).
  const db = createAdminClient();
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();

  type Gym = { id: string; name: string; slug: string; status: string | null; phone: string | null };
  type Setting = { gym_id: string; enabled: boolean; qr_checkin_enabled: boolean; support_phone: string | null };
  const countOf = { count: 'exact', head: true } as const;

  const [
    gymRows, settingRows, assistantRows, contactRows, messageRows, intentRows,
    { count: totalContacts }, { count: linkedContacts }, { count: totalMessages }, { count: inbound7d },
  ] = await loadAll([
    everyRow<Gym>((from, to) => db.from('gyms').select('id, name, slug, status, phone')
      .not('status', 'in', '("terminated")').order('name', { ascending: true }).order('id').range(from, to)),
    everyRow<Setting>((from, to) => db.from('gym_whatsapp_settings').select('gym_id, enabled, qr_checkin_enabled, support_phone')
      .order('gym_id').range(from, to)),
    // The assistant's switch is kept with the rest of its settings, where the
    // owner's own page saves it.
    everyRow<{ gym_id: string }>((from, to) => db.from('gym_ai_settings').select('gym_id').eq('enabled', true)
      .order('gym_id').range(from, to)),
    // Everyone who has written to a gym, which is who that gym's own WhatsApp
    // tab lists. Counting by the gym a person last talked to took them away
    // from every other gym they belong to.
    everyRow<{ gym_id: string; whatsapp_contacts: { profile_id: string | null } }>((from, to) => db.from('whatsapp_contact_gyms')
      .select('gym_id, whatsapp_contacts!inner(profile_id)').order('contact_id').order('gym_id').range(from, to)),
    everyRow<{ gym_id: string | null }>((from, to) => db.from('whatsapp_messages').select('gym_id')
      .gte('created_at', since).not('gym_id', 'is', null).order('id').range(from, to)),
    everyRow<{ gym_id: string | null }>((from, to) => db.from('whatsapp_payment_intents').select('gym_id')
      .eq('status', 'pending').order('id').range(from, to)),
    db.from('whatsapp_contacts').select('id', countOf),
    db.from('whatsapp_contacts').select('id', countOf).not('profile_id', 'is', null),
    db.from('whatsapp_messages').select('id', countOf),
    db.from('whatsapp_messages').select('id', countOf).eq('direction', 'inbound').gte('created_at', since),
  ]);

  const settings = new Map(settingRows.rows.map((s) => [s.gym_id, s]));
  const withAssistant = new Set(assistantRows.rows.map((s) => s.gym_id));

  // Tallied here rather than with one grouped query per number: the API has no
  // GROUP BY, and a count per gym per number is far more round trips.
  const tally = (rows: { gym_id: string | null }[]) => {
    const n = new Map<string, number>();
    for (const { gym_id } of rows) if (gym_id) n.set(gym_id, (n.get(gym_id) ?? 0) + 1);
    return n;
  };
  const contacts = tally(contactRows.rows);
  const linked = tally(contactRows.rows.filter((c) => c.whatsapp_contacts.profile_id));
  const msgs = tally(messageRows.rows);
  const intents = tally(intentRows.rows);

  const gyms: GymChannelRow[] = gymRows.rows.map((g) => {
    const s = settings.get(g.id);
    return {
      id: g.id,
      name: g.name,
      slug: g.slug,
      status: g.status,
      // No row means the gym has never opened its WhatsApp tab. It is still
      // fully served on the defaults in lib/whatsapp/settings.ts — enabled,
      // assistant off — so the page must show those, not blanks. The assistant is
      // switched on elsewhere, and a gym that has it isn't on the defaults either.
      configured: Boolean(s) || withAssistant.has(g.id),
      enabled: s?.enabled ?? true,
      aiEnabled: withAssistant.has(g.id),
      qrCheckinEnabled: s?.qr_checkin_enabled ?? true,
      supportPhone: s?.support_phone ?? g.phone,
      contacts: contacts.get(g.id) ?? 0,
      linkedContacts: linked.get(g.id) ?? 0,
      messages7d: msgs.get(g.id) ?? 0,
      pendingIntents: intents.get(g.id) ?? 0,
    };
  });

  return (
    <WhatsAppConsole
      gyms={gyms}
      env={envStatus()}
      businessNumber={process.env.WHATSAPP_BUSINESS_NUMBER ?? null}
      totals={{ contacts: totalContacts ?? 0, linkedContacts: linkedContacts ?? 0, messagesAllTime: totalMessages ?? 0, inbound7d: inbound7d ?? 0 }}
      tooManyToCount={[contactRows, messageRows, intentRows].some((r) => r.truncated)}
    />
  );
}
