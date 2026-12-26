'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireAuth } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { dateOfBirthError, emergencyPhoneError, parseGender } from '@/lib/profile-validation';
import { normalizeNgPhone, splitName } from '@/lib/format';
import { reportProblem } from '@/lib/user-problem';

export type SaveState = { ok: boolean; error: string | null };

// Member edits their own profile. RLS (profiles_update_no_escalation) restricts
// to id = auth.uid() and blocks any role change, so this is safe on the session.
export async function updateMemberProfile(_prev: SaveState, formData: FormData): Promise<SaveState> {
  const user = await requireAuth();
  const full_name = String(formData.get('full_name') ?? '').trim().slice(0, 120);
  if (!full_name) return { ok: false, error: 'Your name is required.' };
  const dateOfBirth = String(formData.get('date_of_birth') ?? '').trim();
  const birthError = dateOfBirthError(dateOfBirth);
  if (birthError) return { ok: false, error: birthError };
  // Phone feeds WhatsApp/SMS reminders and front-desk lookup, which only work
  // on a valid Nigerian number — same rule as join and staff walk-in. Stored
  // normalized (0803…), or cleared when left blank.
  const phoneRaw = String(formData.get('phone') ?? '').trim();
  const phone = phoneRaw ? normalizeNgPhone(phoneRaw) : null;
  if (phoneRaw && !phone) return { ok: false, error: 'Enter a valid phone number (e.g. 0803 123 4567), or leave it blank.' };
  // An emergency contact may be abroad, so only the shape is checked.
  const emergencyPhone = String(formData.get('emergency_contact_phone') ?? '').trim().slice(0, 32) || null;
  const emergencyError = emergencyPhoneError(emergencyPhone);
  if (emergencyError) return { ok: false, error: emergencyError };
  const gender = parseGender(formData.get('gender'));
  if (!gender.ok) return { ok: false, error: gender.error };
  // full_name is GENERATED in the live DB — update the split parts instead.
  const patch = {
    ...splitName(full_name),
    phone,
    date_of_birth: dateOfBirth || null,
    gender: gender.value,
    address: String(formData.get('address') ?? '').trim().slice(0, 300) || null,
    emergency_contact_name: String(formData.get('emergency_contact_name') ?? '').trim().slice(0, 120) || null,
    emergency_contact_phone: emergencyPhone,
    updated_at: new Date().toISOString(),
  };
  const supabase = await createClient();
  const { error } = await supabase.from('profiles').update(patch).eq('id', user.id);
  if (error) {
    console.error(`[profile] member update failed: ${error.message}`);
    reportProblem('a profile could not be saved', error);
    return { ok: false, error: 'Could not save your details. Please try again.' };
  }
  revalidatePath('/dashboard/profile');
  revalidatePath('/dashboard');
  redirect('/dashboard/profile');
}

// Update the signed-in user's own profile row. RLS restricts the update to
// id = auth.uid(), so no service role is needed.
export async function updateOwnProfile(_prev: SaveState, formData: FormData): Promise<SaveState> {
  const user = await requireAuth();
  const full_name = String(formData.get('full_name') ?? '').trim().slice(0, 120);
  const specialisation = String(formData.get('specialisation') ?? '').trim().slice(0, 160) || null;
  const bio = String(formData.get('bio') ?? '').trim().slice(0, 2000) || null;
  if (!full_name) return { ok: false, error: 'Name is required.' };

  const supabase = await createClient();
  // full_name is GENERATED in the live DB — update the split parts instead.
  const { error } = await supabase
    .from('profiles')
    .update({ ...splitName(full_name), specialisation, bio, updated_at: new Date().toISOString() })
    .eq('id', user.id);
  if (error) {
    console.error(`[profile] own update failed: ${error.message}`);
    reportProblem('a profile could not be saved', error);
    return { ok: false, error: 'Could not save your profile. Please try again.' };
  }

  revalidatePath('/coach/settings');
  revalidatePath('/coach');
  return { ok: true, error: null };
}
