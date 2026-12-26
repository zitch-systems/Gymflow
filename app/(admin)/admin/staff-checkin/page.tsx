import type { Route } from 'next';
import Link from 'next/link';
import QRCode from 'qrcode';
import { ScanLine, Clock, Users, Search, Download, Printer } from 'lucide-react';
import { requireStaff } from '@/lib/auth/dal';
import { ROOT_DOMAIN } from '@/lib/tenant';
import { createClient } from '@/lib/supabase/server';
import { load, loadAll, loadExtra } from '@/lib/load';
import { watDateISO, watDayStartUtc } from '@/lib/format';
import { CheckInButton } from '@/components/admin/checkin-button';
import { CodeRedeem } from '@/components/admin/code-redeem';
import { qrDeepLink, QR_WINDOW_SECONDS } from '@/lib/whatsapp/checkin';
import { AutoRefresh } from '@/components/admin/auto-refresh';
import { checkInMethodLabel } from '@/lib/method-labels';
import { membersCan } from '@/lib/entitlements';

export const metadata = { title: 'Check-In' };
export const dynamic = 'force-dynamic';
// Generates a 1024px door-QR data URL on render; give it headroom like the
// other image-producing routes rather than the platform default.
export const maxDuration = 60;

export default async function AdminCheckin({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { gym } = await requireStaff();
  const supabase = await createClient();
  const sp = await searchParams;
  // Door QRs and codes need the member app, so they come with the same plan.
  const door = membersCan(gym).useApp;

  // Real, printable door QR: members scan it to check in (?via=qr auto-checks
  // the signed-in member into their gym). Points at the gym's own branded
  // subdomain (<slug>.gymflow.ng) — matching the invite-page QR codes — rather
  // than the apex, so every printed/shared link stays on the gym's domain.
  const origin = `https://${gym.slug}.${ROOT_DOMAIN}`;
  const checkinUrl = `${origin}/checkin?via=qr`;
  const q = (sp.q ?? '').trim();
  const safe = q.replace(/[(),%*]/g, ' ').trim();

  // QR render + the two independent check-in queries in parallel (previously
  // three sequential awaits).
  // A second door QR that opens WhatsApp with the check-in message pre-filled,
  // for members who use the WhatsApp channel rather than the app. It encodes a
  // wa.me link, so a phone's ordinary camera opens it — no app, no sign-in at
  // the door. Null when the platform number or signing secret isn't configured,
  // and the panel simply doesn't render.
  const waNumber = process.env.WHATSAPP_BUSINESS_NUMBER || process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || null;
  // A gym on "Live QR only" gets a time-limited code here instead of the
  // printable one, and the page refreshes itself to keep it current. When the
  // setting can't be read the panel is left out: the printable code would be
  // refused at a gym on live codes.
  const waSettings = door && await loadExtra('the WhatsApp check-in setting', supabase
    .from('gym_whatsapp_settings').select('qr_rotating').eq('gym_id', gym.id).maybeSingle());
  const waRotating = Boolean(waSettings && (waSettings.data as { qr_rotating: boolean } | null)?.qr_rotating);
  const waLink = waNumber && waSettings ? qrDeepLink(gym, waNumber, { rotating: waRotating }) : null;

  // WAT day start, matching the open-visits query below and every other
  // check-in boundary in the codebase. This was `new Date(); setHours(0,0,0,0)`
  // — server-local, i.e. UTC on Vercel — so visits between 00:00 and 01:00 WAT
  // counted against the wrong day.
  const dayStartIso = watDayStartUtc(watDateISO());

  const [doorQr, waQr, { data: feed }, { data: openRows }, { count: todayCount }] = await loadAll([
    QRCode.toDataURL(checkinUrl, { margin: 2, width: 1024, errorCorrectionLevel: 'M', color: { dark: '#0a0b0e', light: '#ffffff' } }),
    waLink
      ? QRCode.toDataURL(waLink, { margin: 2, width: 1024, errorCorrectionLevel: 'M', color: { dark: '#0a0b0e', light: '#ffffff' } })
      : Promise.resolve(null),
    supabase
      .from('check_ins')
      .select('id, checked_in_at, checked_out_at, check_in_method, member_id')
      .eq('gym_id', gym.id)
      .order('checked_in_at', { ascending: false })
      .limit(12),
    // Members currently inside: open visits (no check-out yet) since the start
    // of today (WAT) — powers the KPI and flips result buttons to "Check out".
    supabase
      .from('check_ins')
      .select('member_id')
      .eq('gym_id', gym.id)
      .eq('status', 'active').is('checked_out_at', null)
      .gte('checked_in_at', watDayStartUtc(watDateISO())),
    // "Check-ins today" as a real COUNT, not a length. It used to be derived
    // from the 12-row display feed above, so the KPI saturated at 12: a gym
    // with 60 visits today reported 12, and once yesterday evening's rows
    // filled the feed it could read LOWER than reality early in the day.
    supabase
      .from('check_ins')
      .select('id', { count: 'exact', head: true })
      .eq('gym_id', gym.id)
      .gte('checked_in_at', dayStartIso),
  ]);
  const inGymIds = new Set((openRows ?? []).map((o) => o.member_id).filter(Boolean) as string[]);

  const todayTotal = todayCount ?? 0;
  const lastTime = feed?.[0]?.checked_in_at
    ? new Date(feed[0].checked_in_at).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false })
    : '—';

  const ids = [...new Set((feed ?? []).map((c) => c.member_id).filter(Boolean) as string[])];
  const { data: profiles } = ids.length
    ? await load(supabase.from('profiles').select('id, full_name, email').in('id', ids))
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.email ?? 'Member']));

  let results: { id: string; full_name: string | null; email: string | null }[] = [];
  if (safe) {
    // One gym-scoped query (links !inner join + trigram-indexed ILIKE). The
    // old two-hop version fetched up to 1000 link rows first, silently
    // missing members beyond the cap in large gyms.
    const { data: matches } = await load(supabase.from('profiles')
      .select('id, full_name, email, gym_member_links!inner(gym_id)')
      .eq('gym_member_links.gym_id', gym.id)
      .eq('gym_member_links.is_active', true)
      .or(`full_name.ilike.%${safe}%,email.ilike.%${safe}%`)
      .limit(10));
    results = (matches ?? []).map(({ id, full_name, email }) => ({ id, full_name, email }));
  }

  return (
    <>
      <div className="page-h"><div><h1>Check-In</h1><p>{gym.name} · {todayTotal} member{todayTotal === 1 ? '' : 's'} in so far today</p></div></div>

      <section className="kpis k3">
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#11d18b1f', color: '#11d18b' }}><ScanLine strokeWidth={1.9} /></div></div><div className="kpi-val">{todayTotal}</div><div className="kpi-lbl">Check-ins today</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#4080ff1f', color: '#4080ff' }}><Clock strokeWidth={1.9} /></div></div><div className="kpi-val">{lastTime}</div><div className="kpi-lbl">Last check-in</div></div>
        <div className="kpi"><div className="kpi-top"><div className="kpi-ic" style={{ background: '#c6f24e1f', color: '#a8d92e' }}><Users strokeWidth={1.9} /></div></div><div className="kpi-val">{inGymIds.size}</div><div className="kpi-lbl">In gym now</div></div>
      </section>

      <section className="ci-grid">
        <div className="scan">
          {door ? <DoorCodes gym={gym} doorQr={doorQr} waQr={waQr} waRotating={waRotating} /> : (
            <>
              <h2>Find the member</h2>
              <p>Type their name to check them in or out. A QR code for the door and codes on members’ phones are part of the Growth plan.</p>
            </>
          )}
          <form className="find" method="get" action="/admin/staff-checkin"><Search strokeWidth={1.75} /><input name="q" defaultValue={q} placeholder="Type a member name…" aria-label="Find member" /></form>
          {q && (
            <div className="ci-results">
              {results.length === 0 ? (
                <p style={{ color: 'var(--gf-text-muted)', fontSize: '0.84rem', margin: '14px 0 0' }}>No members match “{q}”.</p>
              ) : results.map((r) => {
                const nm = r.full_name ?? r.email ?? 'Member';
                return (
                  <div className="ci-result" key={r.id}>
                    <span className="gf-avatar gf-avatar-sm">{nm.charAt(0).toUpperCase()}</span>
                    <div className="m"><strong>{nm}</strong><small>{r.email ?? ''}</small></div>
                    <CheckInButton memberId={r.id} checkedIn={inGymIds.has(r.id)} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="panel">
          <div className="panel-h"><div><h2>Today&apos;s check-ins</h2><div className="sub"><span className="gf-status-dot active">Live</span></div></div></div>
          {(feed ?? []).length === 0 ? (
            <div className="empty"><div className="eic"><ScanLine strokeWidth={1.6} /></div><h2>No check-ins yet</h2><p>Members appear here as they arrive.</p></div>
          ) : (
            <div className="feed">
              {(feed ?? []).map((c) => {
                const nm = c.member_id ? (nameById.get(c.member_id) ?? 'Member') : 'Member';
                const fmt = (iso: string) => new Date(iso).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
                const t = c.checked_in_at ? fmt(c.checked_in_at) : '—';
                const out = c.checked_out_at ? fmt(c.checked_out_at) : null;
                return (
                  <div className="feed-row" key={c.id}>
                    <span className="gf-avatar gf-avatar-sm">{nm.charAt(0).toUpperCase()}</span>
                    <span className="feed-meta"><strong>{nm}</strong><small>{checkInMethodLabel(c.check_in_method, 'QR scan')} · {out ? 'checked out' : 'in gym'}</small></span>
                    <span className="feed-time">{t}{out ? ` – ${out}` : ''}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

/** The QR for the door, the WhatsApp one when it is set up, and the box for a member's code. */
function DoorCodes({ gym, doorQr, waQr, waRotating }: {
  gym: { name: string; slug: string }; doorQr: string; waQr: string | null; waRotating: boolean;
}) {
  return (
    <>
      <div className="door-qr">
        {/* eslint-disable-next-line @next/next/no-img-element -- generated data-URL QR */}
        <img src={doorQr} alt={`Check-in QR for ${gym.name}`} width={168} height={168} />
      </div>
      <h2>Scan, code, or search</h2>
      <p>Members scan this QR at the entrance, read you a code from their check-in page, or you find them below. Redeeming toggles: it checks members out if they’re already in.</p>
      <div style={{ display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
        <a className="gf-btn gf-btn-secondary gf-btn-sm" href={doorQr} download={`gymflow-${gym.slug}-checkin-qr.png`} style={{ textDecoration: 'none' }}>
          <Download strokeWidth={2} size={15} /> Download PNG
        </a>
        <Link
          className="gf-btn gf-btn-primary gf-btn-sm"
          href={`/print-qr/${gym.slug}?type=checkin` as Route}
          target="_blank"
          rel="noreferrer"
          style={{ textDecoration: 'none' }}
        >
          <Printer strokeWidth={2} size={15} /> Print A4 poster
        </Link>
      </div>

      {waQr && (
        <div style={{ borderTop: '1px solid var(--gf-border)', paddingTop: 14, marginBottom: 14 }}>
          <div className="door-qr" style={{ marginBottom: 8 }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- generated data-URL QR */}
            <img src={waQr} alt={`WhatsApp check-in QR for ${gym.name}`} width={132} height={132} />
          </div>
          {waRotating ? (
            <>
              <AutoRefresh seconds={60} />
              <p style={{ margin: 0 }}>
                <strong>Live WhatsApp check-in.</strong> Keep this screen at reception. The code changes every{' '}
                {Math.round(QR_WINDOW_SECONDS / 60)} minutes, so a photo of it stops working. Members point their camera at it,
                hit send in WhatsApp, and they’re in.
              </p>
            </>
          ) : (
            <>
              <p style={{ margin: 0 }}>
                <strong>WhatsApp check-in.</strong> Members point their camera at this one — WhatsApp opens with the
                message ready, they hit send, and they’re in. It writes the same visit record as the QR above, so your
                numbers and history stay in one place.
              </p>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 10 }}>
                <a
                  className="gf-btn gf-btn-secondary gf-btn-sm"
                  href={waQr}
                  download={`gymflow-${gym.slug}-whatsapp-qr.png`}
                  style={{ textDecoration: 'none' }}
                >
                  <Download strokeWidth={2} size={15} /> Download PNG
                </a>
              </div>
            </>
          )}
        </div>
      )}
      <CodeRedeem />
    </>
  );
}
