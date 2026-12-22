import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_PLATFORM_COMMISSION_PCT } from '@/lib/paystack';
import { captureServerEvent } from '@/lib/server-error';

// The platform's own defaults, read from the singleton platform_settings row.
//
// This exists because the same number had three answers: the code constant
// below (1), the gyms column default (5.00, which is what every live gym is
// actually on), and a hardcoded "3%" on the platform settings page that was
// wired to nothing. A platform operator reading their own console was told a
// commission rate GymFlow does not charge.
//
// The row is now the answer, and the constant is what happens when there is no
// row (a fresh local database) or a sign-up can't read it. Note which way that
// fallback leans: it is the CONSERVATIVE number, not the generous one. GymFlow
// under-charges itself rather than over-charging a gym that never agreed to it.

/* eslint-disable @typescript-eslint/no-explicit-any */
// platform_settings postdates lib/database.types.ts, the same reason the
// WhatsApp and two-factor tables are cast at their call sites.
type Db = SupabaseClient<any, any, any>;

export type PlatformSettings = {
  defaultCommissionPct: number;
  defaultTrialDays: number;
};

export const FALLBACK_SETTINGS: PlatformSettings = {
  defaultCommissionPct: DEFAULT_PLATFORM_COMMISSION_PCT,
  defaultTrialDays: 14,
};

/** The platform defaults, or a throw when they can't be read. For the operator's
 *  own screens: the settings form must never offer the fallback as if it were
 *  the saved value, because saving it would make it so. */
export async function getPlatformSettingsOrThrow(db: Db): Promise<PlatformSettings> {
  const { data, error } = await db
    .from('platform_settings')
    .select('default_commission_pct, default_trial_days')
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`platform settings read failed: ${[error.code, error.message].filter(Boolean).join(' ')}`);
  if (!data) return FALLBACK_SETTINGS;

  const row = data as { default_commission_pct: number | string | null; default_trial_days: number | null };
  // numeric(5,2) arrives as a string from PostgREST.
  const pct = Number(row.default_commission_pct);
  const days = Number(row.default_trial_days);
  return {
    defaultCommissionPct: Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : FALLBACK_SETTINGS.defaultCommissionPct,
    defaultTrialDays: Number.isFinite(days) && days >= 0 && days <= 365 ? days : FALLBACK_SETTINGS.defaultTrialDays,
  };
}

/** The same, for a gym signing itself up. Never throws: that must not fail
 *  because a settings read did. The gym starts on the fallback, and the operator
 *  is told, because its rate then needs correcting by hand. */
export async function getPlatformSettings(db: Db): Promise<PlatformSettings> {
  try {
    return await getPlatformSettingsOrThrow(db);
  } catch (e) {
    await captureServerEvent('a new gym may have started on fallback commission and trial', {
      source: 'platform-settings', error: e instanceof Error ? e.message : String(e),
    });
    return FALLBACK_SETTINGS;
  }
}

/** When a gym provisioned now should stop being on trial. */
export function trialEndsAt(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}
