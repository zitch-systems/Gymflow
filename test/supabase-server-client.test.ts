import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], set: () => {} }) }));

import { createClient } from '@/lib/supabase/server';
import { tryTwice } from '@/lib/auth/unreachable';

// What Next.js does to fetch while a page renders (next/dist/server/lib/
// dedupe-fetch): the same GET gets the same answer, unless it carries a signal.
function rememberingFetch(answers: { status: number; body: unknown }[]) {
  const memory = new Map<string, { status: number; body: string }>();
  const asked: string[] = [];
  const fetchLike = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const key = `${url} ${JSON.stringify([...new Headers(init?.headers).entries()])}`;
    let answer = init?.signal ? undefined : memory.get(key);
    if (!answer) {
      asked.push(url);
      const next = answers.shift() ?? { status: 500, body: { message: 'nothing left' } };
      answer = { status: next.status, body: JSON.stringify(next.body) };
      if (!init?.signal) memory.set(key, answer);
    }
    return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
  };
  return { asked, fetchLike };
}

const read = (db: Awaited<ReturnType<typeof createClient>>) => () => db.from('gym_member_links').select('gym_id').eq('user_id', 'u1').maybeSingle();
const TIMED_OUT = { status: 500, body: { code: '57014', message: 'canceling statement due to statement timeout' } };

describe('the database client while a page renders', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://db.test');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('really asks again after a failure, instead of being handed the same failure', async () => {
    const { asked, fetchLike } = rememberingFetch([TIMED_OUT, { status: 200, body: [{ gym_id: 'g1' }] }]);
    vi.stubGlobal('fetch', fetchLike);
    const res = await tryTwice(read(await createClient()));
    expect(res.error).toBeNull();
    expect(res.data).toEqual({ gym_id: 'g1' });
    expect(asked).toHaveLength(2);
  });

  it('still shares a good answer between a layout and its page', async () => {
    const { asked, fetchLike } = rememberingFetch([{ status: 200, body: [{ gym_id: 'g1' }] }]);
    vi.stubGlobal('fetch', fetchLike);
    const db = await createClient();
    await read(db)(); await read(db)();
    expect(asked).toHaveLength(1);
  });

  it('gives up after the second failure', async () => {
    const { asked, fetchLike } = rememberingFetch([TIMED_OUT, TIMED_OUT, { status: 200, body: [] }]);
    vi.stubGlobal('fetch', fetchLike);
    const res = await tryTwice(read(await createClient()));
    expect(res.error).toMatchObject({ code: '57014' });
    expect(asked).toHaveLength(2);
  });
});

describe('what is worth asking twice', () => {
  const tries = async (answer: { error: unknown; status?: number }) => {
    let n = 0;
    await tryTwice(async () => { n += 1; return answer; });
    return n;
  };

  it('repeats a query that timed out and an Auth server that did not answer', async () => {
    expect(await tries({ error: { code: '57014' }, status: 500 })).toBe(2);
    expect(await tries({ error: { status: 503 } })).toBe(2);
    expect(await tries({ error: { message: 'fetch failed' } })).toBe(2);
  });

  it('does not repeat an answer that would be the same, or a wait the client has already done', async () => {
    expect(await tries({ error: null, status: 200 })).toBe(1);
    expect(await tries({ error: { status: 403 } })).toBe(1); // signed out
    expect(await tries({ error: { code: '42501' }, status: 403 })).toBe(1);
    // Its own three repeats take about seven seconds.
    for (const status of [0, 503, 520]) expect(await tries({ error: { message: 'down' }, status }), String(status)).toBe(1);
  });
});
