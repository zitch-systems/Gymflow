import type { PoolClient } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';

// A narrow stand-in for the Supabase client that runs every call in the test
// database: the reads, writes, access rules, triggers and SQL functions are the
// real ones. (./fake-supabase.ts keeps everything in memory instead, for tests
// that are only about our own code.)

type Op = 'select' | 'insert' | 'update' | 'rpc';

export function pgSupabase(c: PoolClient, options: {
  /** Return a message to make this call fail before it reaches the database. */
  fail?: (on: string, op: Op) => string | null | undefined;
} = {}): SupabaseClient {
  // Over the API every call is its own transaction. A savepoint gives a refused
  // statement the same effect here: nothing written, and the next one still runs.
  async function query(on: string, op: Op, sql: string, params: unknown[]) {
    const message = options.fail?.(on, op);
    if (message) return { data: null, error: { message } };
    await c.query('savepoint api_call');
    try {
      const { rows } = await c.query(sql, params);
      await c.query('release savepoint api_call');
      return { data: rows, error: null };
    } catch (e) {
      await c.query('rollback to savepoint api_call');
      return { data: null, error: e as { message: string; code?: string } };
    }
  }

  function from(table: string) {
    const params: unknown[] = [], where: string[] = [];
    const sorts: string[] = [];
    let limit = '', patch: Record<string, unknown> | null = null;
    let row: Record<string, unknown> | null = null;
    const param = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const run = () => {
      if (row) {
        return query(table, 'insert', `insert into public.${table} (${Object.keys(row).join(',')}) values (${Object.values(row).map(param).join(',')}) returning *`, params);
      }
      if (patch) {
        // The filters took their places first; the new values follow.
        const set = Object.entries(patch).map(([k, v]) => `${k}=${param(v)}`).join(',');
        return query(table, 'update', `update public.${table} set ${set} where ${where.join(' and ')} returning *`, params);
      }
      const order = sorts.length ? ` order by ${sorts.join(',')}` : '';
      return query(table, 'select', `select * from public.${table}${where.length ? ` where ${where.join(' and ')}` : ''}${order}${limit}`, params);
    };
    const compare = (sign: string) => (k: string, v: unknown) => { where.push(`${k}${sign}${param(v)}`); return b; };
    /** The words after a column in is() and not(). Values in a list can't be sent
     *  as one parameter, so only plain ones are let through. */
    const words = (op: string, v: unknown): string => {
      const text = String(v);
      if (op === 'is' && /^(null|true|false)$/.test(text)) return `is ${text}`;
      if (op === 'in' && /^\([\w,]+\)$/.test(text)) return `in (${text.slice(1, -1).split(',').map((x) => `'${x}'`).join(',')})`;
      throw new Error(`test database: ${op} ${text} is not supported`);
    };
    const b = {
      select: () => b,
      eq: compare('='), gt: compare('>'), gte: compare('>='), lt: compare('<'), lte: compare('<='),
      in(k: string, v: unknown[]) { where.push(`${k}=any(${param(v)})`); return b; },
      is(k: string, v: unknown) { where.push(`${k} ${words('is', v)}`); return b; },
      not(k: string, op: string, v: unknown) { where.push(`not (${k} ${words(op, v)})`); return b; },
      order(k: string, o: { ascending: boolean }) { sorts.push(`${k} ${o.ascending ? 'asc' : 'desc'}`); return b; },
      limit(n: number) { limit = ` limit ${n}`; return b; },
      range(from: number, to: number) { limit = ` limit ${to - from + 1} offset ${from}`; return b; },
      insert(v: Record<string, unknown>) { row = v; return b; },
      update(v: Record<string, unknown>) { patch = v; return b; },
      async maybeSingle() { const r = await run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: <T>(resolve: (r: { data: unknown[] | null; error: unknown }) => T, reject?: (e: unknown) => T) => run().then(resolve, reject),
    };
    return b;
  }

  async function rpc(name: string, args: Record<string, unknown> = {}) {
    const named = Object.keys(args).map((k, i) => `${k}=>$${i + 1}`).join(',');
    const { data, error } = await query(name, 'rpc', `select public.${name}(${named}) as result`, Object.values(args));
    return { data: data?.[0].result ?? null, error };
  }

  return { from, rpc } as unknown as SupabaseClient;
}
