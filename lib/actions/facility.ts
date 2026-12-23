'use server';

import { actionError } from '@/lib/action-error';
import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireStaff, ADMIN_ROLES } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { loadExtra, saveExtra } from '@/lib/load';
import { storagePathFromPublicUrl, watDateISO } from '@/lib/format';
import { EXPENSE_CATEGORIES } from '@/lib/facility';
import { checkImage } from '@/lib/upload-image';

export type FState = { ok: boolean; error: string | null };

// Only accept a strict YYYY-MM-DD date; anything else (empty, partial, a
// locale-formatted value) becomes null so a malformed string can never reach
// Postgres and throw `22007 invalid input syntax for type date`.
function cleanDate(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

// equipment.status — constrained by equipment_status_check to these values;
// the Facility page maps them to OK/Service/Down labels.
const EQUIPMENT_STATUS = new Set(['active', 'maintenance', 'retired', 'lost']);

// Upper bound for any single naira figure typed into this page.
const MAX_NAIRA = 1_000_000_000;

// Create or edit a piece of equipment (owner/manager/staff via the
// equipment_admin_staff_write RLS policy). Redirects back to the Facility page.
export async function saveEquipment(_prev: FState, fd: FormData): Promise<FState> {
  const id = String(fd.get('id') ?? '') || null;
  const name = String(fd.get('name') ?? '').trim().slice(0, 120);
  if (!name) return { ok: false, error: 'Equipment name is required.' };
  let status = String(fd.get('status') ?? 'active');
  if (!EQUIPMENT_STATUS.has(status)) status = 'active';
  const priceRaw = fd.get('purchase_price');
  const photo = fd.get('photo');
  const removePhoto = fd.get('remove_photo') === 'on';
  // Validate the photo before any DB work (the gym-assets bucket also enforces
  // image/* and a 2 MB cap at the storage layer).
  if (photo instanceof File && photo.size > 0) {
    if (!photo.type.startsWith('image/')) return { ok: false, error: 'Photo must be an image.' };
    if (photo.size > 2_000_000) return { ok: false, error: 'Photo must be under 2 MB.' };
  }
  const row = {
    name,
    category: String(fd.get('category') ?? '').trim().slice(0, 60) || null,
    location: String(fd.get('location') ?? '').trim().slice(0, 120) || null,
    status,
    serial_number: String(fd.get('serial_number') ?? '').trim().slice(0, 80) || null,
    vendor: String(fd.get('vendor') ?? '').trim().slice(0, 120) || null,
    purchase_date: cleanDate(fd.get('purchase_date')),
    purchase_price: priceRaw && Number.isFinite(Number(priceRaw)) && Number(priceRaw) > 0 && Number(priceRaw) <= MAX_NAIRA ? Number(priceRaw) : null,
    last_maintenance_date: cleanDate(fd.get('last_maintenance_date')),
    next_maintenance_date: cleanDate(fd.get('next_maintenance_date')),
    maintenance_notes: String(fd.get('maintenance_notes') ?? '').trim().slice(0, 2000) || null,
  };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    // Storage write via the service-role client (caller already authorized by
    // requireStaff; path is server-controlled). Avoids the storage-RLS failure
    // the user-scoped client hits when its token doesn't reach storage.
    let storage: SupabaseClient = supabase;
    try { storage = createAdminClient(); } catch { /* no service key — user client */ }

    const patch: { photo_url?: string | null } = {};
    if (photo instanceof File && photo.size > 0) {
      // Type/extension come from the allowlist, never from the client — see
      // lib/upload-image.ts. This bucket is public, so an SVG stored here
      // would be served same-origin and execute.
      const checked = checkImage(photo, 3_000_000);
      if (!checked.ok) return { ok: false, error: checked.error };
      const path = `${gym.id}/equipment/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${checked.ext}`;
      const { error: upErr } = await storage.storage.from('gym-assets').upload(path, photo, { contentType: checked.contentType, upsert: true });
      if (upErr) return { ok: false, error: friendlyDbError(upErr, 'The upload failed. Check the file and try again.') };
      patch.photo_url = storage.storage.from('gym-assets').getPublicUrl(path).data.publicUrl;
    } else if (removePhoto) {
      patch.photo_url = null;
    }

    // Photo being replaced or removed on an existing row → capture the old
    // object path first so it can be deleted (timestamped paths → orphans).
    let oldPhotoPath: string | null = null;
    if (id && 'photo_url' in patch) {
      const prev = await loadExtra('the photo being replaced', supabase.from('equipment').select('photo_url').eq('id', id).eq('gym_id', gym.id).maybeSingle());
      oldPhotoPath = storagePathFromPublicUrl(prev?.data?.photo_url);
    }

    const payload = { ...row, ...patch };
    const { error } = id
      ? await supabase.from('equipment').update(payload).eq('id', id).eq('gym_id', gym.id)
      : await supabase.from('equipment').insert({ gym_id: gym.id, ...payload });
    if (error) return { ok: false, error: friendlyDbError(error) };
    if (oldPhotoPath && oldPhotoPath !== storagePathFromPublicUrl(patch.photo_url)) {
      await saveExtra('the removal of a replaced equipment photo', storage.storage.from('gym-assets').remove([oldPhotoPath]));
    }
    logAudit({ action: id ? 'equipment_updated' : 'equipment_created', table: 'equipment', actorId: user.id, gymId: gym.id, recordId: id, values: { name, status } });
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/operations');
}

// Delete a piece of equipment.
export async function deleteEquipment(_prev: FState, fd: FormData): Promise<FState> {
  const id = String(fd.get('id') ?? '');
  if (!id) return { ok: false, error: 'Missing equipment id.' };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { error } = await supabase.from('equipment').delete().eq('id', id).eq('gym_id', gym.id);
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'equipment_deleted', table: 'equipment', actorId: user.id, gymId: gym.id, recordId: id });
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  redirect('/admin/operations');
}

// Log a facility expense (inline form on the Facility page).
export async function logExpense(_prev: FState, fd: FormData): Promise<FState> {
  const category = String(fd.get('category') ?? 'other');
  const amount = Number(fd.get('amount') ?? 0);
  if (!(EXPENSE_CATEGORIES as readonly string[]).includes(category)) return { ok: false, error: 'Choose a valid category.' };
  // Number('Infinity') is > 0 and Postgres numeric stores it, which would turn
  // every expense total on the dashboard into ∞.
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_NAIRA) return { ok: false, error: 'Enter a valid amount.' };
  try {
    const { user, gym } = await requireStaff(ADMIN_ROLES);
    const supabase = await createClient();
    const { error } = await supabase.from('expenses').insert({
      gym_id: gym.id,
      category,
      amount,
      description: String(fd.get('description') ?? '').trim().slice(0, 500) || null,
      expense_date: cleanDate(fd.get('expense_date')) ?? watDateISO(),
      created_by: user.id,
    });
    if (error) return { ok: false, error: friendlyDbError(error) };
    logAudit({ action: 'expense_logged', table: 'expenses', actorId: user.id, gymId: gym.id, values: { category, amount } });
  } catch (e) {
    return { ok: false, error: actionError(e) };
  }
  revalidatePath('/admin/operations');
  return { ok: true, error: null };
}
