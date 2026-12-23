'use server';

import { revalidatePath } from 'next/cache';
import { actionError } from '@/lib/action-error';
import { requireMember } from '@/lib/auth/dal';
import { createClient } from '@/lib/supabase/server';
import { gymCanUse, memberLockedMessage } from '@/lib/entitlements';
import {
  checkInCore, checkOutCore, generateCodeCore, openVisit,
  type CheckinResult, type CheckoutResult, type CodeResult,
} from '@/lib/checkin-core';

// No `export type { … }` here — see the note in lib/actions/renew.ts. A
// 'use server' file may only export async functions, and Turbopack re-emitted
// the type-only re-export as a real one, killing the module at evaluation.
// Import these from '@/lib/checkin-core'.

// Web (cookie-session) entry points for the door. The rules — who may enter,
// what an open visit is, how a front-desk code is minted — live in
// lib/checkin-core.ts, because the Android app reaches the same door through
// /api/app/checkin with a bearer token. These wrappers do the two things the
// core deliberately doesn't: resolve the caller from cookies, and tell Next
// which cached routes the write invalidated.

// Self check-in — inserts a check_in row for the signed-in member at their gym.
export async function selfCheckIn(): Promise<CheckinResult> {
  try {
    const { user, gym } = await requireMember();

    // The member app is a Growth surface. app/(member)/layout.tsx walls the page
    // this button lives on, but a layout does not run for an action POST — and a
    // Server Action id stays callable by anyone who ever loaded the page, so the
    // wall is chrome and this is the gate. gymCanUse keeps gyms that predate the
    // repositioning (legacy_full_access) working; /api/app/checkin refuses the
    // phone the same way, in requireApiMember.
    if (!gymCanUse(gym, 'member_app')) return { ok: false, error: memberLockedMessage(gym.name, 'the member app') };

    const supabase = await createClient();
    const res = await checkInCore(supabase, user.id, gym);
    if (res.ok) revalidatePath('/dashboard');
    return res;
  } catch (e) {
    return { ok: false, error: actionError(e, 'You could not be checked in. Please try again.') };
  }
}

// Self check-out — closes the member's open visit for today.
export async function selfCheckOut(): Promise<CheckoutResult> {
  try {
    const { user, gym } = await requireMember();
    const supabase = await createClient();
    const res = await checkOutCore(supabase, user.id, gym.id);
    if (res.ok) revalidatePath('/dashboard');
    return res;
  } catch (e) {
    return { ok: false, error: actionError(e, 'You could not be checked out. Please try again.') };
  }
}

// Is the member currently inside? The check-in page polls this while a
// front-desk code is on screen so the phone flips to "you're in / see you next
// time" the moment reception redeems the code.
//
// Null when we can't tell, so the page keeps what it shows and asks again.
// "Not inside" would tell a member waiting to check out that they already had.
export async function checkinState(): Promise<{ checkedIn: boolean } | null> {
  try {
    const { user, gym } = await requireMember();
    const supabase = await createClient();
    const open = await openVisit(supabase, gym.id, user.id);
    return { checkedIn: Boolean(open) };
  } catch {
    return null;
  }
}

// Front-desk code — a short-lived, single-use 6-digit code the member reads out
// to reception instead of scanning.
export async function generateCheckinCode(): Promise<CodeResult> {
  try {
    const { user, gym } = await requireMember();

    // Same gate as selfCheckIn — a front-desk code is the door by another name.
    if (!gymCanUse(gym, 'member_app')) return { ok: false, error: memberLockedMessage(gym.name, 'the member app') };

    const supabase = await createClient();
    return await generateCodeCore(supabase, user.id, gym);
  } catch (e) {
    return { ok: false, error: actionError(e, 'Couldn’t generate a code. Please try again.') };
  }
}
