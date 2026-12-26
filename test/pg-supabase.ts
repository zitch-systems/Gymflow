import type { FieldDef, PoolClient } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';

// A narrow stand-in for the Supabase client that runs every call in the test
// database: the reads, writes, access rules, triggers and SQL functions are the
// real ones. (./fake-supabase.ts keeps everything in memory instead, for tests
// that are only about our own code.)

type Op = 'select' | 'insert' | 'update' | 'rpc';
type Row = Record<string, unknown>;

/** Values the way the API sends them: days and times as text, numbers as numbers. */
const asSent = (row: Row, fields: FieldDef[]): Row => Object.fromEntries(fields.map(({ name, dataTypeID }) => {
  const v = row[name];
  if (v === null) return [name, null];
  if (dataTypeID === 1082) return [name, (v as Date).toISOString().slice(0, 10)];
  if (dataTypeID === 1184) return [name, (v as Date).toISOString()];
  if (dataTypeID === 1700 || dataTypeID === 20) return [name, Number(v)];
  return [name, v];
}));

export function pgSupabase(c: PoolClient, options: {
  /** Return a message to make this call fail before it reaches the database. */
  fail?: (on: string, op: Op) => string | null | undefined;
} = {}): SupabaseClient {
  // Over the API every call is its own transaction. A savepoint gives a refused
  // statement the same effect here: nothing written, and the next one still runs.
  async function query(on: string, op: Op, sql: string, params: unknown[]): Promise<{ data: Row[] | null; error: unknown }> {
    const message = options.fail?.(on, op);
    if (message) return { data: null, error: { message } };
    await c.query('savepoint api_call');
    try {
      const { rows, fields } = await c.query<Row>(sql, params);
      await c.query('release savepoint api_call');
      return { data: rows.map((row) => asSent(row, fields)), error: null };
    } catch (e) {
      await c.query('rollback to savepoint api_call');
      return { data: null, error: e };
    }
  }

  /** `source` is what to read from: a table, or a function called with `params`. */
  function relation(on: string, op: 'select' | 'rpc', source: string, params: unknown[], counted: boolean) {
    const where: string[] = [];
    const sorts: string[] = [];
    let limit = '', columns = '*', row: Row | null = null, patch: Row | null = null, wants = false;
    const param = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const filter = () => (where.length ? ` where ${where.join(' and ')}` : '');
    // Asking for a written row back needs permission to read it, so only when asked.
    const back = () => (wants ? ` returning ${columns}` : '');
    const run = async (): Promise<{ data: unknown; error: unknown; count?: number }> => {
      if (row) {
        return query(on, 'insert', `insert into ${source} (${Object.keys(row).join(',')}) values (${Object.values(row).map(param).join(',')})${back()}`, params);
      }
      if (patch) {
        // The filters took their places first; the new values follow.
        const set = Object.entries(patch).map(([k, v]) => `${k}=${param(v)}`).join(',');
        return query(on, 'update', `update ${source} set ${set}${filter()}${back()}`, params);
      }
      const order = sorts.length ? ` order by ${sorts.join(',')}` : '';
      const found = await query(on, op, `select ${columns} from ${source}${filter()}${order}${limit}`, params);
      if (!found.data) return found;
      // A function that gives one value comes back as a column with its own name.
      if (op === 'rpc' && found.data.length === 1 && Object.keys(found.data[0]).join() === on) return { ...found, data: found.data[0][on] };
      if (!counted) return found;
      const total = await query(on, op, `select count(*) as n from ${source}${filter()}`, params);
      return { ...found, error: total.error, count: total.data?.[0].n as number };
    };
    const compare = (sign: string) => (k: string, v: unknown) => { where.push(`${k}${sign}${param(v)}`); return b; };
    /** The words after a column in is() and not(). Values in a list can't be sent
     *  as one parameter, so only plain ones are let through. */
    const words = (name: string, v: unknown): string => {
      const text = String(v);
      if (name === 'is' && /^(null|true|false)$/.test(text)) return `is ${text}`;
      if (name === 'in' && /^\([\w,]+\)$/.test(text)) return `in (${text.slice(1, -1).split(',').map((x) => `'${x}'`).join(',')})`;
      throw new Error(`test database: ${name} ${text} is not supported`);
    };
    const b = {
      /** Some columns can't be read by everybody, so only the ones asked for are.
       *  Rows from a joined table, as in "plans(name)", are left out. */
      select(asked = '*', o?: { count?: string }) {
        wants = true; counted ||= Boolean(o?.count);
        columns = asked.replace(/,?\s*[\w!:]+\s*\([^)]*\)/g, '').trim() || '*';
        return b;
      },
      eq: compare('='), gt: compare('>'), gte: compare('>='), lt: compare('<'), lte: compare('<='),
      in(k: string, v: unknown[]) { where.push(`${k}=any(${param(v)})`); return b; },
      is(k: string, v: unknown) { where.push(`${k} ${words('is', v)}`); return b; },
      not(k: string, name: string, v: unknown) { where.push(`not (${k} ${words(name, v)})`); return b; },
      /** Only the "a.eq.1,b.eq.2" kind. */
      or(conditions: string) {
        where.push(`(${conditions.split(',').map((one) => {
          const [k, name, ...v] = one.split('.');
          if (name !== 'eq') throw new Error(`test database: or(${one}) is not supported`);
          return `${k}=${param(v.join('.'))}`;
        }).join(' or ')})`);
        return b;
      },
      order(k: string, o: { ascending: boolean }) { sorts.push(`${k} ${o.ascending ? 'asc' : 'desc'}`); return b; },
      limit(n: number) { limit = ` limit ${n}`; return b; },
      range(from: number, to: number) { limit = ` limit ${to - from + 1} offset ${from}`; return b; },
      insert(v: Row) { row = v; return b; },
      update(v: Row) { patch = v; return b; },
      async maybeSingle() { const r = await run(); return { data: (r.data as Row[] | null)?.[0] ?? null, error: r.error }; },
      then: <T>(resolve: (r: { data: unknown; error: unknown; count?: number }) => T, reject?: (e: unknown) => T) => run().then(resolve, reject),
    };
    return b;
  }

  const from = (table: string) => relation(table, 'select', `public.${table}`, [], false);
  const rpc = (name: string, args: Row = {}, o?: { count?: string }) => {
    const named = Object.keys(args).map((k, i) => `${k}=>$${i + 1}`).join(',');
    return relation(name, 'rpc', `public.${name}(${named})`, Object.values(args), Boolean(o?.count));
  };

  return { from, rpc } as unknown as SupabaseClient;
}
