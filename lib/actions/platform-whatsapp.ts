'use server';

import { friendlyDbError } from '@/lib/db-error';
import { revalidatePath } from 'next/cache';
import { requirePlatformAdmin } from '@/lib/auth/dal';
import { createAdminClient } from '@/lib/supabase/admin';
import { logAudit } from '@/lib/audit';
import { isUnavailable, resolveAi } from '@/lib/ai/settings';
import { SUPERADMIN_ROUTE } from '@/lib/superadmin-path';
import { isUuid } from '@/lib/uuid';

// Platform-side control of the shared WhatsApp number.
//
// One Meta business number fronts every gym, so "is this gym live on WhatsApp"
// is a platform decision as much as a tenant one. The gym owner's own tab
// (/admin/whatsapp) writes the same rows for their gym only; these actions reach
// across tenants and are therefore platform-admin gated and service-role.

export type ChannelState = {
  ok: boolean; error: string | null; message?: string;
  /** Saved, but it won't do anything until this is sorted out. */
  warning?: string;
};

/** The three per-gym switches this page owns, and where each one is kept.
 *  Anything else stays the gym's. */
const FLAGS = {
  enabled: { table: 'gym_whatsapp_settings', column: 'enabled', name: 'channel' },
  // The owner's own "Assistant enabled" tick, not a second switch beside it.
  assistant: { table: 'gym_ai_settings', column: 'enabled', name: 'assistant' },
  qr_checkin_enabled: { table: 'gym_whatsapp_settings', column: 'qr_checkin_enabled', name: 'QR check-in' },
} as const;

type Flag = keyof typeof FLAGS;

function isFlag(v: string): v is Flag {
  return Object.prototype.hasOwnProperty.call(FLAGS, v);
}

/** What GymFlow can do about an assistant that is on but can't answer. */
const FIX: Partial<Record<string, string>> = {
  no_provider: 'Switch one on, with a key, under AI providers.',
  no_key: 'Switch it on, with a key, under AI providers.',
};

/**
 * Flip one WhatsApp switch for one gym.
 *
 * Upsert rather than update: a gym that has never opened its WhatsApp tab has
 * no settings row at all — it runs entirely on the defaults in
 * lib/whatsapp/settings.ts — so an UPDATE would report success having changed
 * nothing. The insert has to carry the other columns' effective defaults, which
 * are the table defaults, so nothing the gym set is disturbed either way.
 */
export async function setGymChannelFlag(_prev: ChannelState, formData: FormData): Promise<ChannelState> {
  const gymId = String(formData.get('gym_id') ?? '');
  const flag = String(formData.get('flag') ?? '');
  const value = String(formData.get('value') ?? '') === 'true';
  if (!isUuid(gymId)) return { ok: false, error: 'Missing gym.' };
  if (!isFlag(flag)) return { ok: false, error: 'Unknown setting.' };

  const admin = await requirePlatformAdmin();
  const db = createAdminClient();

  const { data: gym, error: gymError } = await db.from('gyms')
    .select('id, name, subscription_plan, legacy_full_access').eq('id', gymId).maybeSingle();
  if (gymError) return { ok: false, error: friendlyDbError(gymError) };
  if (!gym) return { ok: false, error: 'That gym no longer exists.' };

  const { table, column, name } = FLAGS[flag];
  const { error } = await db
    .from(table)
    .upsert({ gym_id: gymId, [column]: value, updated_at: new Date().toISOString() } as never, { onConflict: 'gym_id' });
  if (error) return { ok: false, error: friendlyDbError(error) };

  logAudit({
    action: 'gym_whatsapp_flag_set', table,
    actorId: admin.id, gymId, recordId: gymId, values: { [flag]: value },
  });
  revalidatePath(`${SUPERADMIN_ROUTE}/whatsapp`);
  const done: ChannelState = { ok: true, error: null, message: `${gym.name}: ${name} ${value ? 'on' : 'off'}.` };
  if (flag !== 'assistant' || !value) return done;

  // Switched on isn't the same as answering. The switch is saved either way, so
  // not being able to find out is no reason to say it wasn't.
  const assistant = await resolveAi(db, gym).catch(() => null);
  if (!assistant || !isUnavailable(assistant)) return done;
  return { ...done, warning: ['It can’t answer members right now.', assistant.detail, FIX[assistant.reason]].filter(Boolean).join(' ') };
}
