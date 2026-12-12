import { normalizeNgPhone } from '@/lib/format';

// WhatsApp identifies people by `wa_id` — an E.164 number with no punctuation
// and no leading plus, e.g. "2348031234567". The rest of GymFlow stores Nigerian
// numbers in local form ("08031234567"), because that is what members type and
// what the profiles table already holds.
//
// Everything crossing the WhatsApp boundary goes through here so the two
// spellings never leak into each other. Getting this wrong is not cosmetic: a
// lookup on the wrong spelling silently fails to find the member, and the
// member is told their number isn't registered while it plainly is.

/**
 * Meta's wa_id → local Nigerian form, or null if it isn't a Nigerian mobile.
 *
 * A wa_id always carries its country code, so only "234…" is Nigerian here
 * (a "0…" local spelling is tolerated for values that were already stored that
 * way). A bare ten-digit number is NOT promoted to Nigerian the way a typed
 * phone field is: "8131234567" from Meta is country code 81, and treating it as
 * 0813 123 4567 would attach a stranger abroad to whichever Nigerian member
 * owns that number.
 */
export function waIdToLocal(waId: string | null | undefined): string | null {
  if (!waId) return null;
  const digits = waId.replace(/\D/g, '');
  if (digits.startsWith('234')) return normalizeNgPhone(`+${digits}`);
  if (digits.startsWith('0')) return normalizeNgPhone(digits);
  return null;
}

/** Local ("0803…") or any accepted spelling → wa_id ("234803…"), or null. */
export function localToWaId(phone: string | null | undefined): string | null {
  const local = normalizeNgPhone(phone);
  return local ? `234${local.slice(1)}` : null;
}

/**
 * Normalise whatever Meta sent into the canonical wa_id we store.
 *
 * Nigerian numbers are folded to one spelling (they arrive in several). Any
 * other country's number is kept as plain E.164 digits: this used to return
 * null for them, which silently dropped every message from a member on a
 * foreign SIM — no reply, no log, nothing for the gym to see. A leading 0 means
 * a local spelling with no country code, which cannot be placed, so it is
 * still refused.
 */
export function canonicalWaId(waId: string | null | undefined): string | null {
  // normalizeNgPhone directly, not waIdToLocal: this also takes numbers typed
  // into a profile, where a bare "8031234567" does mean a Nigerian mobile.
  const ng = localToWaId(waId);
  if (ng) return ng;
  return internationalDigits(waId);
}

/**
 * The canonical wa_id for a value that came from Meta (or was stored from one).
 * Same folding as canonicalWaId for Nigerian numbers, but with no guessing: a
 * number without the 234 country code is kept as the international number it is.
 */
export function inboundWaId(waId: string | null | undefined): string | null {
  const ng = localToWaId(waIdToLocal(waId));
  if (ng) return ng;
  return internationalDigits(waId);
}

/** E.164 digits (8–15, no leading 0) for a non-Nigerian number, else null. */
export function internationalDigits(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  // "+…" or a bare international number; a local NG spelling already matched above.
  return digits;
}

// The spellings a phone number might already be stored under in `profiles`.
// Historical rows were written by several different paths (web join, mobile
// signup, staff-created members, CSV import) and were never normalised, so a
// member lookup has to try all of them rather than assume the local form.
export function phoneVariants(local: string): string[] {
  const intl = `234${local.slice(1)}`;
  return [local, `+${intl}`, intl, local.replace(/^0/, '')];
}

/** Pretty form for display back to a member: "+234 803 123 4567". */
export function formatWaId(waId: string | null | undefined): string {
  const local = waIdToLocal(waId);
  if (!local) {
    const intl = internationalDigits(waId);
    return intl ? `+${intl}` : waId ?? '';
  }
  return `+234 ${local.slice(1, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

// A tel: link a member can tap to phone their gym. Falls back to returning the
// raw string when it isn't a Nigerian mobile — gyms legitimately publish
// landlines and short codes, and refusing to show one because it doesn't match
// an NG mobile pattern would be worse than showing it unformatted.
export function dialLink(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const trimmed = phone.trim();
  if (!trimmed) return null;
  const local = normalizeNgPhone(trimmed);
  if (local) return `+234${local.slice(1)}`;
  return /^[+\d][\d\s()-]{4,}$/.test(trimmed) ? trimmed.replace(/[\s()-]/g, '') : null;
}
