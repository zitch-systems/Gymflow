'use server';

import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { getGymPrivateSettings, requireStaff, MANAGER_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { loadAll, loadExtra, saveExtra } from '@/lib/load';
import { redactOperationalText } from '@/lib/operational-core';
import { createSubaccount, resolveAccount, DEFAULT_PLATFORM_COMMISSION_PCT } from '@/lib/paystack';
import { rateLimit } from '@/lib/rate-limit';
import { storagePathFromPublicUrl } from '@/lib/format';
import { GYM_NAME_MAX } from '@/lib/tenant';
import { checkImage } from '@/lib/upload-image';
import { cacDocError, parseCacNumber } from '@/lib/cac';
import { normalizeWebsite } from '@/lib/website-url';
import { sendPlatformEmail, platformAppUrl } from '@/lib/email/send';
import { getGymOwnerEmails } from '@/lib/email/recipients';
import { payoutAccountReviewed } from '@/lib/email/templates/platform';

export type GymSaveState = { ok: boolean; error: string | null };

// Client to use for gym-asset STORAGE writes. Prefer the service-role client
// (bypasses storage RLS — correct for these already-authorized server actions,
// where the object path is server-controlled). Fall back to the user client if
// the service-role key isn't configured, so uploads still work where RLS holds.
function storageWriter(userClient: Awaited<ReturnType<typeof createClient>>) {
  try { return createAdminClient(); } catch { return userClient; }
}

export type VerifyAccountResult = { ok: true; accountName: string } | { ok: false; error: string };

// Interactive account-name lookup for the payout form (client → server, since it
// needs the Paystack secret key). Owners/managers only.
export async function verifyBankAccount(accountNumber: string, bankCode: string): Promise<VerifyAccountResult> {
  if (!/^\d{10}$/.test(accountNumber) || !/^\d{3,6}$/.test(bankCode)) {
    return { ok: false, error: 'Enter a 10-digit account number and pick a bank.' };
  }
  try {
    const { user } = await requireStaff(MANAGER_ROLES);
    // Each call resolves a real account name at Paystack — throttle per user so
    // the endpoint can't be scripted into an account-name enumeration oracle.
    if (!(await rateLimit(`verify-bank:user:${user.id}`, 10, 600))) {
      return { ok: false, error: 'Too many lookups — wait a few minutes and try again.' };
    }
    return await resolveAccount(accountNumber, bankCode);
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// NOTE: the old savePayout action (single bank-on-file + locked change-request
// flow) was superseded by lib/actions/payout-accounts.ts (multiple accounts,
// self-service active switch) and removed as dead code — its locked branch
// inserted into payout_change_requests through the user client, the source of
// the "new row violates row-level security policy" error. reviewPayoutRequest
// below stays so platform admins can drain any legacy pending requests.

// Platform-admin review of a pending payout change request. Approve writes the
// new bank into the gym row and (with Paystack keys) rebuilds the subaccount.
// Reject just marks the request rejected with an optional reason.
export type ReviewPayoutState = { ok: boolean; error: string | null };

// Both branches of the review tell the same audience the same kind of thing,
// and neither may fail the decision over a mail — it is already written and the
// superadmin has moved on. The gym's name is loaded here rather than at the two
// call sites because the reject path never needed it before.
async function mailPayoutReview(
  db: ReturnType<typeof createAdminClient>,
  req: { gym_id: string; bank_name: string; account_number: string },
  approved: boolean,
  reason: string | null,
): Promise<void> {
  if (!process.env.RESEND_API_KEY) return;
  try {
    const [{ data: gym }, owners] = await loadAll([
      db.from('gyms').select('name').eq('id', req.gym_id).maybeSingle(),
      getGymOwnerEmails(db, req.gym_id),
    ]);
    if (owners.length === 0) return;
    await sendPlatformEmail({
      to: owners,
      ...payoutAccountReviewed({
        gymName: (gym as { name: string } | null)?.name ?? 'your gym',
        approved,
        bankName: req.bank_name,
        last4: req.account_number.slice(-4),
        reason,
        payoutSettingsUrl: platformAppUrl('/admin/settings'),
      }),
      template: 'payout_account_reviewed',
    });
  } catch (e) {
    // The decision is recorded either way.
    console.error('[payout-review] owners could not be told by email:', redactOperationalText((e as Error).message, 300));
  }
}

export async function reviewPayoutRequest(_prev: ReviewPayoutState, formData: FormData): Promise<ReviewPayoutState> {
  const requestId = String(formData.get('request_id') ?? '');
  const decision = String(formData.get('decision') ?? ''); // 'approve' | 'reject'
  const allowNameMismatch = formData.get('allow_name_mismatch') === 'on';
  const rejectReason = String(formData.get('reject_reason') ?? '').trim() || null;
  if (!requestId || !['approve', 'reject'].includes(decision)) {
    return { ok: false, error: 'Missing or invalid decision.' };
  }
  try {
    const { requirePlatformAdmin } = await import('@/lib/auth/dal');
    const adminUser = await requirePlatformAdmin();
    const db = createAdminClient();

    const { data: req, error: rErr } = await db.from('payout_change_requests').select('*').eq('id', requestId).maybeSingle();
    if (rErr) return { ok: false, error: friendlyDbError(rErr) };
    if (!req) return { ok: false, error: 'Request not found.' };
    const r = req as unknown as {
      id: string; gym_id: string; bank_name: string; bank_code: string;
      account_number: string; account_name: string; name_matches: boolean; status: string;
    };
    if (r.status !== 'pending') return { ok: false, error: `This request is already ${r.status}.` };

    if (decision === 'reject') {
      const { error } = await db.from('payout_change_requests').update({
        status: 'rejected', reject_reason: rejectReason, reviewed_by: adminUser.id, reviewed_at: new Date().toISOString(),
      } as never).eq('id', r.id);
      if (error) return { ok: false, error: friendlyDbError(error) };
      logAudit({ action: 'payout_request_rejected', table: 'payout_change_requests', actorId: adminUser.id, gymId: r.gym_id, recordId: r.id, values: { reject_reason: rejectReason } });
      // Payouts stay paused until they send valid details, and the reason is
      // the only thing that stops them resubmitting the same account.
      await mailPayoutReview(db, r, false, rejectReason);
      revalidatePath('/superadmin/payout-approvals');
      return { ok: true, error: null };
    }

    // Approve
    if (!r.name_matches && !allowNameMismatch) {
      return { ok: false, error: 'Account name doesn’t match the business name. Tick "allow name mismatch" to approve anyway.' };
    }
    const { data: gymRow, error: gErr } = await db.from('gyms').select('name, platform_commission_pct').eq('id', r.gym_id).maybeSingle();
    if (gErr) return { ok: false, error: friendlyDbError(gErr) };
    if (!gymRow) return { ok: false, error: 'Gym not found.' };
    const commission = (gymRow as { platform_commission_pct: number | null }).platform_commission_pct;
    const gymName = (gymRow as { name: string }).name;

    const gymPatch: Record<string, unknown> = {
      bank_name: r.bank_name, bank_code: r.bank_code, account_number: r.account_number, account_name: r.account_name, payouts_locked: true,
    };
    if (allowNameMismatch) gymPatch.payout_name_match_override = true;
    const { error: uErr } = await db.from('gyms').update(gymPatch as never).eq('id', r.gym_id);
    if (uErr) return { ok: false, error: friendlyDbError(uErr) };

    if (process.env.PAYSTACK_SECRET_KEY) {
      const sub = await createSubaccount({
        businessName: gymName,
        bankCode: r.bank_code,
        accountNumber: r.account_number,
        percentageCharge: commission == null ? DEFAULT_PLATFORM_COMMISSION_PCT : Number(commission),
      });
      if (!sub.ok) return { ok: false, error: `Bank saved, but connecting payouts failed: ${sub.error}` };
      const { error: scErr } = await db.from('gyms').update({ paystack_subaccount_code: sub.subaccountCode }).eq('id', r.gym_id);
      if (scErr) return { ok: false, error: friendlyDbError(scErr) };
    }

    const { error: doneErr } = await db.from('payout_change_requests').update({
      status: 'approved', allow_name_mismatch: allowNameMismatch, reviewed_by: adminUser.id, reviewed_at: new Date().toISOString(),
    } as never).eq('id', r.id);
    if (doneErr) return { ok: false, error: friendlyDbError(doneErr) };

    logAudit({ action: 'payout_request_approved', table: 'payout_change_requests', actorId: adminUser.id, gymId: r.gym_id, recordId: r.id, values: { allow_name_mismatch: allowNameMismatch } });
    await mailPayoutReview(db, r, true, null);
    revalidatePath('/superadmin/payout-approvals');
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Update the gym's public profile. RLS gyms_update_owner_only restricts this to
// owners/managers of the gym.
export async function updateGym(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const name = String(formData.get('name') ?? '').trim();
  if (!name) return { ok: false, error: 'Gym name is required.' };
  if (name.length > GYM_NAME_MAX) return { ok: false, error: `Gym name must be ${GYM_NAME_MAX} characters or fewer.` };
  // Amenities post as a comma-separated string; store as a trimmed, de-duped array.
  const amenities = Array.from(new Set(
    String(formData.get('amenities') ?? '').split(',').map((a) => a.trim().slice(0, 40)).filter(Boolean),
  )).slice(0, 30);
  // Social handles/URLs — keep only the platforms actually filled in. Stored as
  // entered (handle or full URL); the landing page normalizes each to a link.
  const SOCIAL_KEYS = ['instagram', 'facebook', 'x', 'tiktok', 'youtube', 'whatsapp'] as const;
  const social_links: Record<string, string> = {};
  for (const k of SOCIAL_KEYS) {
    const v = String(formData.get(`social_${k}`) ?? '').trim().slice(0, 200);
    if (v) social_links[k] = v;
  }
  // Curated Instagram posts — one permalink per line. Keep only well-formed
  // instagram.com post/reel/tv links (de-duped, capped) so the landing page's
  // official embed always has valid URLs to render.
  const instagram_posts = Array.from(new Set(
    String(formData.get('instagram_posts') ?? '')
      .split(/[\n,]+/).map((s) => s.trim())
      .filter((u) => /^https?:\/\/(www\.)?instagram\.com\/(p|reel|reels|tv)\/[A-Za-z0-9_-]+/i.test(u)),
  )).slice(0, 6);
  // CAC registration number. Optional — a gym mid-registration shouldn't be
  // locked out of saving its address — but rejected outright when it's present
  // and malformed, rather than stored as typed: this number gets read off the
  // profile by a human checking a payout account against a real company.
  const cacRaw = String(formData.get('cac_number') ?? '').trim();
  let cac_number: string | null = null;
  if (cacRaw) {
    const parsed = parseCacNumber(cacRaw);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    cac_number = parsed.value;
  }

  // Website: owners type bare domains ("powerhouse.ng"), so the field is plain
  // text and the scheme is added here. Anything that is not an http(s) URL is
  // refused, never stored, so a later link to it can't become javascript:.
  const websiteRaw = String(formData.get('website') ?? '').trim().slice(0, 300);
  let website: string | null = null;
  if (websiteRaw) {
    const normalized = normalizeWebsite(websiteRaw);
    if (!normalized) return { ok: false, error: 'Enter a valid website, e.g. powerhouse.ng or https://powerhouse.ng.' };
    website = normalized;
  }

  const patch = {
    name,
    cac_number,
    tagline: String(formData.get('tagline') ?? '').trim().slice(0, 160) || null,
    description: String(formData.get('description') ?? '').trim().slice(0, 2000) || null,
    city: String(formData.get('city') ?? '').trim().slice(0, 80) || null,
    state: String(formData.get('state') ?? '').trim() || null,
    phone: String(formData.get('phone') ?? '').trim().slice(0, 32) || null,
    email: String(formData.get('email') ?? '').trim().slice(0, 254) || null,
    address: String(formData.get('address') ?? '').trim().slice(0, 240) || null,
    website,
    amenities,
    social_links,
    instagram_posts: instagram_posts.length ? instagram_posts : null,
  };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const { error } = await supabase.from('gyms').update(patch as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'gym_updated', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: patch });
    try { revalidatePath('/admin/settings'); revalidatePath(`/g/${gym.slug}`); } catch { /* stale-cache tolerable — don't fail the action */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Marketing/tracking + live-chat IDs for the public landing page. These are all
// public client-side identifiers (no secrets), validated to fixed shapes so the
// landing page can only ever interpolate a clean ID into a known script
// template — never raw markup. Empty fields clear that integration.
export async function updateMarketing(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const raw = {
    ga4: String(formData.get('ga4') ?? '').trim(),
    meta_pixel: String(formData.get('meta_pixel') ?? '').trim(),
    chat_provider: String(formData.get('chat_provider') ?? '').trim(),
    chat_id: String(formData.get('chat_id') ?? '').trim(),
  };
  // Validate each public ID's shape; reject rather than store something the
  // landing script can't use. All are optional.
  const integrations: Record<string, string> = {};
  if (raw.ga4) {
    if (!/^G-[A-Z0-9]{4,20}$/i.test(raw.ga4)) return { ok: false, error: 'Google Analytics ID should look like G-XXXXXXX.' };
    integrations.ga4 = raw.ga4.toUpperCase();
  }
  if (raw.meta_pixel) {
    if (!/^\d{6,20}$/.test(raw.meta_pixel)) return { ok: false, error: 'Meta Pixel ID should be the numeric ID (6–20 digits).' };
    integrations.meta_pixel = raw.meta_pixel;
  }
  if (raw.chat_provider && raw.chat_id) {
    if (raw.chat_provider !== 'crisp' && raw.chat_provider !== 'tawk') return { ok: false, error: 'Pick a supported live-chat provider.' };
    // Crisp: a UUID website ID. Tawk.to: "propertyId/widgetId" (hex segments).
    const ok = raw.chat_provider === 'crisp'
      ? /^[0-9a-f-]{20,40}$/i.test(raw.chat_id)
      : /^[0-9a-f]{16,30}\/[0-9a-z]{5,20}$/i.test(raw.chat_id);
    if (!ok) return { ok: false, error: raw.chat_provider === 'crisp' ? 'Crisp Website ID looks off — copy it from Crisp → Settings → Setup.' : 'Tawk.to ID should look like propertyId/widgetId.' };
    integrations.chat_provider = raw.chat_provider;
    integrations.chat_id = raw.chat_id;
  }
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const value = Object.keys(integrations).length ? integrations : null;
    const { error } = await supabase.from('gyms').update({ integrations: value } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'gym_integrations_updated', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: integrations });
    try { revalidatePath('/admin/settings'); revalidatePath(`/g/${gym.slug}`); } catch { /* stale-cache tolerable */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Upload one or more photos to the gym's public gallery. Appends their public
// URLs to gyms.gallery_urls (capped). Owner/manager; mirrors uploadLogo's
// storage handling (gym-assets bucket, first path segment = gym id for RLS).
export async function uploadGymPhotos(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const files = formData.getAll('photos').filter((f): f is File => f instanceof File && f.size > 0);
  if (files.length === 0) return { ok: false, error: 'Choose at least one image to upload.' };
  let totalBytes = 0;
  for (const f of files) {
    if (!f.type.startsWith('image/')) return { ok: false, error: 'Every file must be an image.' };
    if (f.size > 2_000_000) return { ok: false, error: 'Each image must be under 2 MB.' };
    totalBytes += f.size;
  }
  // The WHOLE multipart request must fit under the Server Action body limit
  // (next.config serverActions.bodySizeLimit) — the per-file cap alone doesn't
  // bound a multi-select, so several photos at once used to blow the limit and
  // Next rejected the request with a cryptic "Body exceeded N MB limit" 500
  // before this action ran. Guard the aggregate so a big batch fails with a
  // clear, actionable message instead; photos can be added in smaller batches.
  if (totalBytes > 2_600_000) {
    return { ok: false, error: 'That’s too much to upload at once — add a few photos per batch (about 2.5 MB total).' };
  }
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const storage = storageWriter(supabase);
    const existing = ((gym as { gallery_urls?: string[] }).gallery_urls ?? []);
    if (existing.length + files.length > 12) {
      return { ok: false, error: `Gallery holds up to 12 photos — you have ${existing.length}.` };
    }
    const added: string[] = [];
    for (const file of files) {
      // Per-file allowlist: the batch only had an aggregate byte cap, so a
      // single SVG rode in alongside legitimate photos. See lib/upload-image.ts.
      const checked = checkImage(file, 2_500_000);
      if (!checked.ok) return { ok: false, error: checked.error };
      const path = `${gym.id}/gallery/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${checked.ext}`;
      const { error: upErr } = await storage.storage.from('gym-assets').upload(path, file, { contentType: checked.contentType, upsert: true });
      if (upErr) return { ok: false, error: friendlyDbError(upErr, 'The upload failed. Check the file and try again.') };
      added.push(storage.storage.from('gym-assets').getPublicUrl(path).data.publicUrl);
    }
    const { error } = await supabase.from('gyms').update({ gallery_urls: [...existing, ...added] } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'gym_photos_added', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: { count: added.length } });
    try { revalidatePath('/admin/settings'); revalidatePath(`/g/${gym.slug}`); } catch { /* tolerable */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Remove one photo from the gallery (by URL) and best-effort delete the object.
export async function removeGymPhoto(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const url = String(formData.get('url') ?? '').trim();
  if (!url) return { ok: false, error: 'Missing photo.' };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const existing = ((gym as { gallery_urls?: string[] }).gallery_urls ?? []);
    // Only a photo that is actually in this gallery. The URL is client input,
    // and the delete below would otherwise remove any object in this gym's
    // folder it named — the logo, or an instructor's avatar.
    if (!existing.includes(url)) return { ok: false, error: 'That photo is no longer in your gallery. Refresh the page.' };
    const next = existing.filter((u) => u !== url);
    const { error } = await supabase.from('gyms').update({ gallery_urls: next } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    // Best-effort storage cleanup, and only under this gym's gallery folder.
    const path = storagePathFromPublicUrl(url);
    if (path && path.startsWith(`${gym.id}/gallery/`) && !path.includes('..')) {
      await saveExtra('the removal of a gallery photo', supabase.storage.from('gym-assets').remove([path]));
    }
    logAudit({ action: 'gym_photo_removed', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id });
    try { revalidatePath('/admin/settings'); revalidatePath(`/g/${gym.slug}`); } catch { /* tolerable */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Save the gym's weekly business hours. Each day can have either a single
// "all day" row or up to 3 split rows (morning/afternoon/evening); the editor
// posts a "mode_<d>" for the day plus session-scoped open/close pairs. Delete
// + insert replaces the whole gym's rows so a session that was toggled off
// simply disappears.
export async function saveBusinessHours(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  type Session = 'all' | 'morning' | 'afternoon' | 'evening';
  // No gym_id: replace_business_hours takes it once as p_gym, so a row shape
  // that can't name a gym is a row shape that can't be pointed at another one.
  type Row = { day_of_week: number; open_time: string | null; close_time: string | null; is_closed: boolean; session: Session };
  const SPLIT_SESSIONS: Session[] = ['morning', 'afternoon', 'evening'];
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const rows: Row[] = [];
    for (let d = 0; d <= 6; d++) {
      const mode = String(formData.get(`mode_${d}`) ?? 'single'); // 'single' | 'split' | 'closed'
      if (mode === 'closed') {
        rows.push({ day_of_week: d, open_time: null, close_time: null, is_closed: true, session: 'all' });
        continue;
      }
      if (mode === 'split') {
        const dayRows: Row[] = [];
        for (const s of SPLIT_SESSIONS) {
          if (formData.get(`enabled_${d}_${s}`) !== 'on') continue;
          const open = String(formData.get(`open_${d}_${s}`) ?? '').trim();
          const close = String(formData.get(`close_${d}_${s}`) ?? '').trim();
          if (!/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close)) {
            return { ok: false, error: `Enter open and close times for every enabled session.` };
          }
          if (open >= close) {
            return { ok: false, error: `A session's close time must be after its open time.` };
          }
          dayRows.push({ day_of_week: d, open_time: open, close_time: close, is_closed: false, session: s });
        }
        if (!dayRows.length) {
          return { ok: false, error: `Enable at least one session for a split day, or mark it closed.` };
        }
        rows.push(...dayRows);
        continue;
      }
      // single (default) — one row for the whole day
      const open = String(formData.get(`open_${d}`) ?? '').trim();
      const close = String(formData.get(`close_${d}`) ?? '').trim();
      if (!open || !close) return { ok: false, error: `Set open and close times for every open day, or mark it closed.` };
      if (open >= close) return { ok: false, error: `Close time must be after open time.` };
      rows.push({ day_of_week: d, open_time: open, close_time: close, is_closed: false, session: 'all' });
    }
    // One RPC, not delete-then-insert: the two-statement version committed the
    // delete before the insert was accepted, so a rejected insert left the gym
    // with no opening hours at all — published on its landing page. The
    // function body is a single transaction, so a bad row rolls the delete back
    // too (20260729_business_hours_split_sessions.sql). SECURITY INVOKER, so
    // the same RLS still decides whether this user may write these rows.
    // `as never`: the function postdates the generated types.
    const { error: saveErr } = await supabase.rpc('replace_business_hours' as never, {
      p_gym: gym.id,
      p_rows: rows,
    } as never);
    if (saveErr) return { ok: false, error: friendlyDbError(saveErr) };
    logAudit({ action: 'business_hours_updated', table: 'business_hours', actorId: user.id, gymId: gym.id, recordId: gym.id });
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    revalidatePath(`/g/${gym.slug}`);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Toggle the four notification channels the Settings → Notifications section
// renders. Cron / reminder writers and lib/email/send.ts both check these flags
// before sending. Owners/managers only.
export async function updateNotifications(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  // Unchecked boxes don't post, so every flag is derived from presence — a
  // missing field is OFF, never "leave as-is".
  const patch = {
    notif_class_reminders:    formData.get('notif_class_reminders')    === 'on',
    notif_renewal_nudges:     formData.get('notif_renewal_nudges')     === 'on',
    notif_payment_receipts:   formData.get('notif_payment_receipts')   === 'on',
    notif_membership_updates: formData.get('notif_membership_updates') === 'on',
  };
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const { error } = await supabase.from('gyms').update(patch as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'notifications_updated', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: patch });
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

// Upload a gym logo to the gym-assets bucket and save its public URL. The
// storage RLS requires the path's first segment to be the gym id.
export async function uploadLogo(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const file = formData.get('logo');
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'Choose an image to upload.' };
  // `startsWith('image/')` admitted image/svg+xml, which the public bucket
  // then served same-origin as executable script — on every branded page the
  // logo appears on. Allowlist raster types and take the extension and stored
  // content type from the allowlist, not from the client. See lib/upload-image.ts.
  const checked = checkImage(file, 2_000_000);
  if (!checked.ok) return { ok: false, error: checked.error };
  try {
    const { gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    // Do the storage write with the service-role client. requireStaff has
    // already authorized the caller and the path is server-controlled
    // (`${gym.id}/…`), so this is safe — and it avoids the storage-RLS
    // "new row violates row-level security policy" that hits the user-scoped
    // client when its token doesn't reach the storage service.
    const storage = storageWriter(supabase);
    const path = `${gym.id}/logo-${Date.now()}.${checked.ext}`;
    const { error: upErr } = await storage.storage.from('gym-assets').upload(path, file, { contentType: checked.contentType, upsert: true });
    if (upErr) return { ok: false, error: friendlyDbError(upErr, 'The upload failed. Check the file and try again.') };
    const { data: pub } = storage.storage.from('gym-assets').getPublicUrl(path);
    const { error } = await supabase.from('gyms').update({ logo_url: pub.publicUrl } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    // The timestamped path never overwrites — delete the object the new logo
    // replaces so re-uploads don't accumulate orphans. Best-effort.
    const oldPath = storagePathFromPublicUrl((gym as { logo_url?: string | null }).logo_url);
    if (oldPath && oldPath !== path) {
      await saveExtra('the removal of a replaced logo', storage.storage.from('gym-assets').remove([oldPath]));
    }
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    try { revalidatePath('/dashboard', 'layout'); } catch { /* member-app cache is idempotent */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

const CAC_EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/**
 * Upload (or replace) the gym's CAC certificate.
 *
 * Goes to the PRIVATE gym-docs bucket, not gym-assets: this document carries
 * the company's registration number and its directors, and gym-assets objects
 * serve off the public CDN without RLS. There is no public URL to store, so the
 * gym row keeps the object PATH and readers mint a short-lived signed URL
 * (cacCertificateUrl below).
 *
 * Uses the caller's own client rather than the service role — the gym_docs_*
 * policies are the access control, and going through them here means the
 * storage layer is exercised as written instead of bypassed.
 */
export async function uploadCacCertificate(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const file = formData.get('certificate');
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'Choose a file to upload.' };
  const fileErr = cacDocError(file);
  if (fileErr) return { ok: false, error: fileErr };

  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    // Extension from the allowlisted type (cacDocError checked it), not the
    // client's file name — a stored name should never disagree with its type.
    const ext = CAC_EXT[file.type] ?? 'pdf';
    const path = `${gym.id}/cac-certificate-${Date.now()}.${ext}`;
    // The document this one replaces. A private gym column, so it comes from
    // the owner/manager-only RPC and not the session's gym row; read before
    // anything is stored, so a failed read leaves nothing behind.
    const oldPath = (await getGymPrivateSettings(gym.id))?.cac_certificate_path ?? null;
    const { error: upErr } = await supabase.storage.from('gym-docs').upload(path, file, { contentType: file.type, upsert: false });
    if (upErr) return { ok: false, error: friendlyDbError(upErr, 'The upload failed. Check the file and try again.') };

    const { error } = await supabase.from('gyms').update({ cac_certificate_path: path } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };

    // Drop the document this one replaces — a superseded certificate is a
    // liability to keep, not an asset. Best-effort.
    if (oldPath && oldPath !== path) {
      await saveExtra('the removal of a replaced CAC certificate', supabase.storage.from('gym-docs').remove([oldPath]));
    }

    // Values, not the file: the audit log records that the certificate changed
    // and who changed it, never the document itself.
    logAudit({ action: 'cac_certificate_uploaded', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: { cac_certificate_path: path } });
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

/**
 * A short-lived link to a stored certificate, or null when there isn't one or a
 * link couldn't be made.
 *
 * Signed per view rather than stored: the URL is the capability, so it should
 * outlive the page that shows it by as little as possible. Ten minutes covers
 * "click through and read it" without leaving a working link in a browser
 * history for a week.
 */
export async function cacCertificateUrl(path: string | null | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    // Gate on the caller being staff of the gym whose folder this is — the
    // bucket policy says the same thing, but this function is exported and
    // shouldn't rely on its only caller being careful.
    const { gym } = await requireStaff();
    if (path.split('/')[0] !== gym.id) return null;
    const supabase = await createClient();
    const link = await loadExtra('a link to the CAC certificate', supabase.storage.from('gym-docs').createSignedUrl(path, 600));
    return link?.data?.signedUrl ?? null;
  } catch {
    return null;
  }
}

// Toggle whether members can request a freeze themselves. Owners/managers only.
// Staff can always freeze manually from the member page regardless of this flag.
export async function updateFreezePolicy(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const enabled = formData.get('member_freeze_enabled') === 'on';
  try {
    const { user, gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    const { error } = await supabase.from('gyms').update({ member_freeze_enabled: enabled }).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'gym_updated', table: 'gyms', actorId: user.id, gymId: gym.id, recordId: gym.id, values: { member_freeze_enabled: enabled } });
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    revalidatePath('/dashboard/profile');
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;

// Save the gym's accent colour (applied across the member app).
export async function updateBranding(_prev: GymSaveState, formData: FormData): Promise<GymSaveState> {
  const color = String(formData.get('brand_color') ?? '').trim();
  if (!HEX.test(color)) return { ok: false, error: 'Pick a valid colour.' };
  try {
    const { gym } = await requireStaff(MANAGER_ROLES);
    const supabase = await createClient();
    // brand_color isn't in the generated types yet — cast to keep tsc happy.
    const { error } = await supabase.from('gyms').update({ brand_color: color } as never).eq('id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    try { revalidatePath('/admin/settings'); } catch { /* stale-cache tolerable — don't fail the action */ }
    try { revalidatePath('/dashboard', 'layout'); } catch { /* member-app cache is idempotent */ }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
}
