import 'server-only';
import { load } from '@/lib/load'; // not loadExtra: that reports its failures through this file
import { createAdminClient } from '@/lib/supabase/admin';
import { gymSlugFromHost } from '@/lib/tenant';
import { SUPERADMIN_ROUTE, sa } from '@/lib/superadmin-path';

// Which gym a failing request belongs to, and what kind of person made it, so an
// alert can say "staff at Iron Hall, on /admin/members".
//
// Only for labelling a problem. The sign-in is read without being checked (Auth
// may be the thing that is down, and checking could renew the session where the
// new one can't be saved), so never decide what someone may do with it.

export type Person = 'gym staff' | 'a coach' | 'a member' | 'a visitor' | 'a GymFlow admin';
export type Asking = { who?: Person; page?: string; gymId?: string };
type Header = (name: string) => string | null | undefined;

const ACTIVE_GYM_COOKIE = 'gf-active-gym'; // lib/auth/dal.ts, which can't be imported here: it reports problems too
const LOOKUP_MS = 2_000;
export const PHONE_APP = 'the phone app';

/** A path without what identifies a person: ids, numbers and invite tokens. */
export function safePage(path: string): string {
  const inside = sa('') as string;
  const page = path === inside || path.startsWith(`${inside}/`) ? SUPERADMIN_ROUTE + path.slice(inside.length) : path;
  return page.split(/[?#]/)[0].split('/').map((part) => (/\d{4,}|.{33,}|^\d+$|%/.test(part) || /^[0-9a-f-]{20,}$/i.test(part) ? '…' : part)).join('/').slice(0, 120);
}

/** Works for a URL's path and for Next's route name ("/(member)/dashboard/page"). */
export function personOn(path: string): Person | undefined {
  const area = path.split('/').filter((part) => part && !part.startsWith('('))[0];
  if (area === 'admin' || area === 'billing') return 'gym staff';
  if (area === 'coach') return 'a coach';
  if (area === 'dashboard') return 'a member';
  if (area === 'superadmin') return 'a GymFlow admin';
  return area === 'api' ? undefined : 'a visitor';
}

function subjectOf(token: string | undefined): string | null {
  try {
    const { sub } = JSON.parse(Buffer.from(token!.split('.')[1], 'base64url').toString()) as { sub?: unknown };
    return typeof sub === 'string' && /^[0-9a-f-]{36}$/i.test(sub) ? sub : null;
  } catch { return null; }
}

/** Supabase keeps the session in one cookie, or in numbered pieces of it. */
function signedInAs(cookies: Map<string, string>): string | null {
  const pieces = [...cookies].flatMap(([name, value]) => {
    const [, n] = /^sb-.+-auth-token(?:\.(\d+))?$/.exec(name) ?? [];
    return /^sb-.+-auth-token(\.\d+)?$/.test(name) ? [{ n: Number(n ?? 0), value }] : [];
  }).sort((a, b) => a.n - b.n).map((piece) => piece.value).join('');
  if (!pieces) return null;
  try {
    const session = pieces.startsWith('base64-') ? Buffer.from(pieces.slice(7), 'base64url').toString() : pieces;
    return subjectOf((JSON.parse(session) as { access_token?: string }).access_token);
  } catch { return null; }
}

function cookiesOf(header: string | null | undefined): Map<string, string> {
  return new Map((header ?? '').split(/;\s*/).flatMap((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) return [];
    const value = pair.slice(at + 1);
    try { return [[pair.slice(0, at), decodeURIComponent(value)] as const]; } catch { return [[pair.slice(0, at), value] as const]; }
  }));
}

async function gymOf(who: Person | undefined, slug: string | null, userId: string | null, chosen: string | null): Promise<string | undefined> {
  if (!slug && !userId) return undefined;
  const admin = createAdminClient();
  if (slug) {
    // gym-status: n/a, only to name the gym in an alert, whatever its status.
    const { data } = await load(admin.from('gyms').select('id').eq('slug', slug).maybeSingle());
    if (data?.id) return data.id;
  }
  if (!userId || who === 'a GymFlow admin') return undefined;
  const staff = async () => (await load(admin.from('gym_staff_links').select('gym_id').eq('user_id', userId).eq('is_active', true).limit(50))).data;
  const member = async () => (await load(admin.from('gym_member_links').select('gym_id').eq('user_id', userId).eq('is_active', true)
    .order('joined_at', { ascending: false }).limit(50))).data;
  const jobs = who === 'a member' ? null : await staff();
  const links = jobs?.length ? jobs : await member();
  const gyms = (links ?? []).flatMap((link) => link.gym_id ?? []);
  return gyms.find((id) => id === chosen) ?? gyms[0];
}

/** Never throws, and gives up on the gym after two seconds. */
export async function whoIsAsking(header: Header, known: Asking & { userId?: string } = {}): Promise<Asking> {
  try {
    const cookies = cookiesOf(header('cookie'));
    const appUser = subjectOf(/^Bearer\s+(\S+)$/i.exec(header('authorization') ?? '')?.[1]);
    const referer = header('referer');
    const path = known.page ?? (appUser ? PHONE_APP : referer && URL.canParse(referer) ? new URL(referer).pathname : undefined);
    const page = path === undefined || path === PHONE_APP ? path : safePage(path);
    const who = known.who ?? (appUser || page === PHONE_APP ? 'a member' : page ? personOn(page) : undefined);
    let gymId = known.gymId;
    if (!gymId) {
      let timer: NodeJS.Timeout | undefined;
      gymId = await Promise.race([
        gymOf(who, gymSlugFromHost(header('x-forwarded-host') ?? header('host') ?? null),
          known.userId ?? appUser ?? signedInAs(cookies), header('x-gym-id') ?? cookies.get(ACTIVE_GYM_COOKIE) ?? null),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LOOKUP_MS) as unknown as NodeJS.Timeout; }),
      ]).catch(() => undefined).finally(() => clearTimeout(timer));
    }
    return { who, page, gymId };
  } catch { return { who: known.who, page: known.page, gymId: known.gymId }; }
}
