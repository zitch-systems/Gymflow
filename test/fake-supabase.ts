import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

// A small in-memory stand-in for the Supabase client, for tests about what our
// code does with an answer or a failure. Access rules, triggers and SQL are only
// real in the test database: use ./db.ts for those.

export type Row = Record<string, unknown>;
type Op = 'select' | 'insert' | 'upsert' | 'update' | 'delete' | 'rpc';
export type Call = { on: string; op: Op; values?: unknown; where: unknown[][] };
/** A `status` of 0 means no answer came back. Lets `after` queries through first
 *  and then fails `times` of them. */
type Failure = { message: string; code?: string; status?: number; after: number; times: number };

const order = (a: unknown, b: unknown): number => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
};
const list = (v: unknown): Row[] => (Array.isArray(v) ? v : [v]) as Row[];
/** A column, or a value inside a JSON one: "metadata->>kind". */
const at = (row: Row, column: string): unknown => {
  const [name, key] = column.split('->>');
  return key ? (row[name] as Row | null | undefined)?.[key] : row[column];
};
/** The API never returns more rows than this for one request, and doesn't say so. */
const PAGE_MAX = 1000;

/** Splits on the commas that aren't inside brackets. */
const parts = (filter: string): string[] => filter.match(/(?:[^,(]|\([^)]*\))+/g) ?? [];
/** One condition of an or(): "status.eq.active", or "and(…,…)". Null when it is
 *  something this doesn't know. */
const matches = (row: Row, condition: string): boolean | null => {
  const all = /^and\((.*)\)$/.exec(condition);
  if (all) {
    const answers = parts(all[1]).map((c) => matches(row, c));
    return answers.includes(null) ? null : answers.every(Boolean);
  }
  const [, column, op, value] = /^(\w+)\.(eq|is|gt|gte|lt|lte)\.([\w-]+)$/.exec(condition) ?? [];
  if (!column) return null;
  if (op === 'is') return String(row[column] ?? null) === value;
  if (row[column] == null) return false;
  const d = order(String(row[column]), value);
  return { eq: d === 0, gt: d > 0, gte: d >= 0, lt: d < 0, lte: d <= 0 }[op] ?? null;
};

export function fakeDb() {
  const tables: Record<string, Row[]> = {};
  const functions: Record<string, (args: Row) => unknown> = {};
  const calls: Call[] = [];
  /** `or` decides which rows match an or() that matches() can't read. */
  const settings: { or?: (row: Row, filter: string, on: string) => boolean } = {};
  let failing: { on: string; op?: Op; error: Failure }[] = [];

  const failure = (on: string, op: Op): Failure | null => {
    const hit = failing.find((f) => f.on === on && (!f.op || f.op === op) && f.error.times > 0)?.error;
    if (!hit) return null;
    if (hit.after > 0) { hit.after -= 1; return null; }
    hit.times -= 1;
    return hit;
  };
  const refuse = ({ message, code, status }: Pick<Failure, 'message' | 'code' | 'status'>) =>
    ({ data: null, count: null, error: { message, code: code ?? 'XX000', details: null, hint: null }, status: status ?? 500 });

  function from(on: string) {
    const call: Call = { on, op: 'select', where: [] };
    const tests: ((row: Row) => boolean)[] = [];
    const sorts: [string, boolean][] = [];
    let wants = false, counted = false, head = false, from = 0, to = Infinity, picked: string[] = [];
    let onConflict: string[] = ['id'];

    const run = () => {
      calls.push(call);
      const failed = failure(on, call.op);
      if (failed) return refuse(failed);
      const rows = (tables[on] ??= []);
      const ok = (data: Row[] | null, count: number | null = null) => ({ data, count, error: null, status: 200 });

      if (call.op === 'insert' || call.op === 'upsert') {
        const saved = list(call.values).map((values) => {
          const old = call.op === 'upsert' && rows.find((r) => onConflict.every((c) => r[c] === values[c]));
          if (old) return Object.assign(old, values);
          const row = { id: randomUUID(), ...values };
          rows.push(row);
          return row;
        });
        return ok(wants ? saved.map((r) => ({ ...r })) : null);
      }
      const hits = rows.filter((row) => tests.every((t) => t(row)));
      if (call.op === 'update') hits.forEach((row) => Object.assign(row, call.values));
      if (call.op === 'delete') tables[on] = rows.filter((row) => !hits.includes(row));
      if (call.op !== 'select') return ok(wants ? hits.map((r) => ({ ...r })) : null);
      hits.sort((a, b) => sorts.reduce((d, [c, up]) => d || (up ? 1 : -1) * order(a[c], b[c]), 0));
      const page = hits.slice(from, Math.min(to, from + PAGE_MAX));
      return ok(head ? null : page.map((r) => ({ ...r, ...Object.fromEntries(picked.map((c) => [c.split('->>')[1], at(r, c)])) })), counted ? hits.length : null);
    };

    const where = (name: string, test: (row: Row, ...args: never[]) => boolean) => (...args: unknown[]) => {
      call.where.push([name, ...args]);
      tests.push((row) => test(row, ...(args as never[])));
      return q;
    };
    const compare = (name: string, pass: (d: number) => boolean) =>
      where(name, (row, c: string, v: unknown) => at(row, c) != null && pass(order(at(row, c), v)));
    const write = (op: Op) => (values?: unknown, options?: { onConflict?: string }) => {
      call.op = op; call.values = values;
      if (options?.onConflict) onConflict = options.onConflict.split(',').map((c) => c.trim());
      return q;
    };
    const one = async (required: boolean) => {
      const result = run();
      if (result.error) return result;
      const rows = (result.data ?? []) as Row[];
      if (rows.length > 1 || (required && !rows.length)) return refuse({ message: 'not a single row', code: 'PGRST116', status: 406 });
      return { ...result, data: rows[0] ?? null };
    };

    const q = {
      select(columns?: string, options?: { count?: string; head?: boolean }) {
        wants = true; counted = Boolean(options?.count); head = options?.head === true;
        picked = (columns ?? '').match(/\w+->>\w+/g) ?? [];
        return q;
      },
      insert: write('insert'), upsert: write('upsert'), update: write('update'), delete: write('delete'),
      eq: where('eq', (row, c: string, v: unknown) => at(row, c) != null && at(row, c) === v),
      neq: where('neq', (row, c: string, v: unknown) => at(row, c) != null && at(row, c) !== v),
      is: where('is', (row, c: string, v: unknown) => (at(row, c) ?? null) === v),
      in: where('in', (row, c: string, v: unknown[]) => v.includes(at(row, c))),
      not: where('not', (row, c: string, op: string, v: unknown) => {
        const value = at(row, c) ?? null;
        if (op === 'is') return value !== v;
        // Written as "(a,b)". Like the real thing, an empty column doesn't match.
        if (op === 'in') return value !== null && !String(v).slice(1, -1).split(',').includes(String(value));
        throw new Error(`fake database: not(${op}) is not supported`);
      }),
      or: where('or', (row, filter: string) => {
        if (settings.or) return settings.or(row, filter, on);
        const answers = parts(filter).map((condition) => matches(row, condition));
        if (answers.includes(null)) throw new Error(`fake database: set db.settings.or to say which rows match ${filter}`);
        return answers.some(Boolean);
      }),
      lt: compare('lt', (d) => d < 0), lte: compare('lte', (d) => d <= 0),
      gt: compare('gt', (d) => d > 0), gte: compare('gte', (d) => d >= 0),
      order(column: string, options?: { ascending?: boolean }) { sorts.push([column, options?.ascending !== false]); return q; },
      limit(n: number) { to = from + n; return q; },
      range(a: number, b: number) { from = a; to = b + 1; return q; },
      single: () => one(true),
      maybeSingle: () => one(false),
      then: <T>(resolve: (value: unknown) => T, reject?: (reason: unknown) => T) => Promise.resolve().then(run).then(resolve, reject),
    };
    return q;
  }

  async function rpc(name: string, args: Row = {}) {
    calls.push({ on: name, op: 'rpc', values: args, where: [] });
    const failed = failure(name, 'rpc');
    if (failed) return refuse(failed);
    if (!functions[name]) throw new Error(`fake database: no function ${name}`);
    return { data: functions[name](args) ?? null, error: null, status: 200 };
  }

  return {
    tables,
    /** Database functions the code under test may call. */
    functions,
    /** Every query that ran, in order. */
    calls,
    ran: (on: string, op?: Op) => calls.filter((c) => c.on === on && (!op || c.op === op)),
    settings,
    /** Make queries on a table, or calls of a function, fail. */
    fail(on: string, op?: Op, error: Partial<Failure> = {}) {
      failing.push({ on, op, error: { message: `${on} is unavailable`, after: 0, times: Infinity, ...error } });
    },
    reset() {
      for (const name of Object.keys(tables)) delete tables[name];
      calls.length = 0;
      failing = [];
    },
    heal() { failing = []; },
    client: { from, rpc } as unknown as SupabaseClient,
  };
}
