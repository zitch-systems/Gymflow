import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import type { PoolClient } from 'pg';
import { asSuperuser, withSession } from './db';
import { pgSupabase } from './pg-supabase';
import { IDS, seed } from './seed';

// Can a gym be put back from its own backup? This deletes one and does it, in the
// order docs/RESTORE.md gives, with every rule of the database switched on, and then
// compares each column with what was there before.

const deps = vi.hoisted(() => ({ admin: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => deps.admin }));
const { buildGymBackup, TABLES, GYM_DETAILS, PEOPLE_COLUMNS, EXCLUDED_COLUMNS, EXCLUDED_TABLES } = await import('@/lib/backup');

type Row = Record<string, unknown>;
const COACH = 'a4444444-4444-4444-8444-444444444444';
const GUIDE = readFileSync('docs/RESTORE.md', 'utf8');
const names = (list: string) => list.split(',').map((name) => name.trim());

/** What each table gives the archive. */
const HELD = new Map([
  ['gyms', names(GYM_DETAILS)], ['profiles', names(PEOPLE_COLUMNS)],
  ...TABLES.map((t): [string, string[]] => [t.table, names(t.columns)]),
]);
const leftOut = (table: string, column: string) =>
  Object.values(EXCLUDED_COLUMNS).some((list) => list.includes(`${table}.${column}`) || list.includes(`*.${column}`));

const columnsOf = () => asSuperuser(async (c) => new Map((await c.query<{ name: string; columns: string[] }>(
  `select r.relname as name, array_agg(a.attname::text order by a.attnum) as columns
     from pg_class r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
    where r.relkind = 'r' and r.relnamespace = 'public'::regnamespace group by 1`)).rows.map((t) => [t.name, t.columns])));

describe('what is in a backup', () => {
  it('has every table a gym has, or a reason why not', async () => {
    const real = await columnsOf();
    const decided = [...HELD.keys(), ...Object.keys(EXCLUDED_TABLES)];
    const ofAGym = [...real].filter(([, columns]) => columns.includes('gym_id')).map(([name]) => name);
    expect(ofAGym.filter((name) => !decided.includes(name))).toEqual([]);
    expect(decided.filter((name) => !real.has(name))).toEqual([]);
  });

  it('has every column of those, or a reason why not', async () => {
    const real = await columnsOf();
    for (const [table, held] of HELD) {
      const columns = real.get(table)!;
      expect(columns.filter((column) => !held.includes(column) && !leftOut(table, column)), `${table} has a column nobody decided about`).toEqual([]);
      expect(held.filter((column) => !columns.includes(column)), `${table} has no such column`).toEqual([]);
    }
    // Nor does the list of reasons keep a column that is in the archive, or is gone.
    const reasons = Object.values(EXCLUDED_COLUMNS).flat().filter((name) => !name.startsWith('*'));
    expect(reasons.filter((name) => {
      const [table, column] = name.split('.');
      return !real.get(table)?.includes(column) || HELD.get(table)?.includes(column);
    })).toEqual([]);
  });
});

/** The rows of a table that belong to the gym, without what the archive leaves out. */
async function rowsOf(c: PoolClient, table: string): Promise<Row[]> {
  const whose = table === 'gyms' ? 'id = $1'
    : table === 'profiles' ? 'id in (select user_id from public.gym_member_links where gym_id = $1 union select user_id from public.gym_staff_links where gym_id = $1)'
      : 'gym_id = $1';
  const { rows } = await c.query<{ row: Row }>(`select to_jsonb(t) as row from public.${table} t where ${whose}`, [IDS.gymA]);
  // An empty text and no text are the same empty cell in a spreadsheet, and the stand-in
  // for the API gives times to the millisecond.
  const same = (v: unknown) => (v === '' ? null : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v).toISOString() : v);
  return rows.map(({ row }) => Object.fromEntries(Object.entries(row).filter(([column]) => !leftOut(table, column)).map(([k, v]) => [k, same(v)])))
    .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
}

/** A CSV file as rows, the way a spreadsheet reads it. An empty cell is no value. */
function rowsIn(csv: string): Row[] {
  if (csv === '(no rows)') return [];
  const lines: string[][] = [[]];
  for (const [, quoted, plain, end] of csv.matchAll(/(?:"((?:[^"]|"")*)"|([^",\n]*))(,|\n|$)/g)) {
    // The tab in front of a cell that starts like a formula is ours: §3 says to take it off.
    lines.at(-1)!.push((quoted?.replaceAll('""', '"') ?? plain).replace(/^\t/, ''));
    if (end === '') break;
    if (end === '\n') lines.push([]);
  }
  const [header, ...rows] = lines;
  return rows.map((cells) => Object.fromEntries(header.map((column, i) => [column, cells[i] === '' ? null : cells[i]])));
}

async function load(c: PoolClient, table: string, rows: Row[], columns: string[]) {
  const generated = (await c.query<{ name: string }>(
    `select column_name as name from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'ALWAYS'`, [table])).rows.map((r) => r.name);
  const lists = (await c.query<{ name: string }>(
    `select column_name as name from information_schema.columns where table_schema = 'public' and table_name = $1 and data_type = 'ARRAY'`, [table])).rows.map((r) => r.name);
  for (const row of rows) {
    const values: Row = Object.fromEntries(columns.filter((column) => !generated.includes(column))
      .map((column) => [column, lists.includes(column) && row[column] ? JSON.parse(String(row[column])) : row[column]]));
    if (table === 'profiles') values.user_id = values.id;
    else if (table !== 'gyms') values.gym_id = IDS.gymA;
    const into = Object.keys(values);
    // Nothing in the cell: the column gets its default, as in a load by hand.
    const cells = into.filter((column) => values[column] !== null);
    await c.query(`insert into public.${table} (${cells.join(',')}) values (${cells.map((_, i) => `$${i + 1}`).join(',')})`, cells.map((column) => values[column]));
  }
}

const fill = () => asSuperuser(async (c) => {
  const [gym, member, plan] = [IDS.gymA, IDS.memberA, IDS.planA];
  const run = (sql: string, ...values: unknown[]) => c.query(sql, values);
  await run('insert into auth.users(id,email) values($1,$2)', COACH, 'emeka@example.com');
  await run('insert into public.gym_staff_links(gym_id,user_id,role,is_active) values($1,$2,$3,true)', gym, COACH, 'instructor');
  await run(`update public.profiles set first_name='Emeka', last_name='Obi', bio='Lifts, "mostly"
and runs', availability='{"mon":["06:00","12:00"]}' where id=$1`, COACH);
  await run(`update public.profiles set first_name='Ada', last_name='=Nwosu', phone='+2348030000001', notification_whatsapp=false, nok_name='Chidi' where id=$1`, member);
  await run(`update public.gyms set amenities='{Sauna,"Free, parking"}', gallery_urls='{https://example.com/a.jpg}', social_links='{"instagram":"gyma"}',
    capacity=40, day_pass_price=3000, member_freeze_enabled=false, cac_number='RC123456' where id=$1`, gym);
  await run(`update public.membership_plans set features='["Sauna","Towels"]', trainer_addon_enabled=true, trainer_addon_price=5000 where id=$1`, plan);
  const sub = (await run(`update public.member_subscriptions set trainer_addon=true, pause_start=current_date+3, pause_end=current_date+10 where member_id=$1 returning id`, member)).rows[0].id;
  const payment = (await run(`update public.payments set plan_id=$2, refunded_amount=2500, platform_settlement='split', platform_commission_pct=5, platform_commission_amount=500,
    platform_commission_basis='percentage', metadata='{"kind":"membership_renewal","receipt":"A, 1"}' where member_id=$1 returning id`, member, plan)).rows[0].id;
  await run(`insert into public.payment_coverage_allocations(payment_id,gym_id,member_id,subscription_id,coverage_start,coverage_end,amount_kobo,with_trainer)
    values($1,$2,$3,$4,current_date,current_date+29,1500000,true)`, payment, gym, member, sub);
  await run(`insert into public.check_ins(gym_id,member_id,status,check_in_method,checked_in_at,checked_out_at) values($1,$2,'completed','self',now()-interval '2 hours',now()-interval '1 hour')`, gym, member);
  const kind = (await run(`insert into public.classes(gym_id,name,description,category,level,instructor,instructor_id,max_capacity,duration_minutes)
    values($1,'Spin','Fast','Cardio','beginner','Emeka Obi',$2,12,45) returning id`, gym, COACH)).rows[0].id;
  const slot = (await run(`insert into public.class_schedules(gym_id,class_id,instructor_id,day_of_week,start_time,end_time,room) values($1,$2,$3,1,'06:30','07:15','Studio 2') returning id`, gym, kind, COACH)).rows[0].id;
  await run(`insert into public.class_bookings(gym_id,member_id,class_id,class_schedule_id,booking_date,status,cancelled_at) values($1,$2,$3,$4,current_date+7,'cancelled',now())`, gym, member, kind, slot);
  await run(`insert into public.instructor_subscriptions(gym_id,instructor_id,member_id,plan_id,status,start_date,end_date) values($1,$2,$3,$4,'active',current_date,current_date+29)`, gym, COACH, member, plan);
  await run(`insert into public.instructor_sessions(gym_id,instructor_id,member_id,scheduled_at,duration_minutes,status) values($1,$2,$3,now()+interval '1 day',30,'scheduled')`, gym, COACH, member);
  await run(`insert into public.instructor_payouts(gym_id,instructor_id,amount,status,processed_at,paystack_transfer_reference,notes) values($1,$2,12000,'paid',now(),'payout-1','December')`, gym, COACH);
  // A day with a break in it.
  await run(`insert into public.business_hours(gym_id,day_of_week,session,open_time,close_time) values($1,1,'morning','05:00','11:00'),($1,1,'evening','16:00','22:00')`, gym);
  await run(`insert into public.gym_zones(gym_id,name,blurb,sort_order) values($1,'Weights','Racks and benches',1)`, gym);
  await run(`insert into public.expenses(gym_id,category,description,amount,expense_date,created_by) values($1,'Fuel','Generator',45000,current_date,$2)`, gym, IDS.ownerA);
  await run(`insert into public.equipment(gym_id,name,status,purchase_price,maintenance_notes) values($1,'Treadmill','maintenance',850000,'Belt slips')`, gym);
  const waiver = (await run(`insert into public.waivers(gym_id,title,content,version,is_active) values($1,'House rules','Train at your own risk.','2',true) returning id`, gym)).rows[0].id;
  await run(`insert into public.waiver_signatures(gym_id,member_id,waiver_id,signature,signature_data,signed_at) values($1,$2,$3,'rev-2','{"method":"explicit_acceptance"}',now())`, gym, member, waiver);
});

describe('putting a gym back from its backup', () => {
  beforeAll(async () => { await seed(); await fill(); });

  it('gives back everything, in the order the guide says', async () => {
    const files = await withSession({ role: 'service_role' }, async (c) => {
      deps.admin = pgSupabase(c);
      const archive = await buildGymBackup(IDS.gymA, 'Gym A');
      expect(archive.failures).toEqual([]);
      return unzipSync(archive.bytes);
    });
    const csv = (label: string) => rowsIn(strFromU8(files[`${label}.csv`]));
    const guide = GUIDE.slice(GUIDE.indexOf('## 4. Load order'), GUIDE.indexOf('## 5.'));
    const order = [...new Set([...guide.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]))].filter((name) => HELD.has(name));
    expect([...order].sort()).toEqual([...HELD.keys()].sort());

    await asSuperuser(async (c) => {
      await c.query('begin');
      try {
        const before = new Map<string, Row[]>();
        for (const table of order) {
          before.set(table, await rowsOf(c, table));
          expect(before.get(table), `nothing in ${table} to put back`).not.toEqual([]);
        }
        // The gym is gone, and everyone in it. Their sign-ins are not ours to restore.
        await c.query('set local session_replication_role = replica');
        await c.query('delete from public.profiles where id = any($1)', [[IDS.ownerA, IDS.memberA, COACH]]);
        for (const table of order) {
          if (table !== 'profiles') await c.query(`delete from public.${table} where ${table === 'gyms' ? 'id' : 'gym_id'} = $1`, [IDS.gymA]);
        }
        await c.query('set local session_replication_role = origin');

        for (const table of order) {
          // Our own triggers off, as the guide says, but the foreign keys stay on: they
          // are what the order is for.
          await c.query(`alter table public.${table} disable trigger user`);
          const spec = TABLES.find((t) => t.table === table);
          const rows = table === 'gyms' ? csv('gym')
            : table === 'profiles' ? [...csv('members').map((r): Row => ({ ...r, id: r.member_id })), ...csv('staff').map((r): Row => ({ ...r, id: r.user_id }))]
              : csv(spec!.label);
          await load(c, table, rows, HELD.get(table)!);
        }
        for (const table of order) expect(await rowsOf(c, table), table).toEqual(before.get(table));

        // And the guide's own check for rows that point at nothing runs, and finds none.
        const { rows } = await c.query<{ broken: number }>(GUIDE.match(/```sql\s+(select c\.conrelid[^`]*)```/)![1]);
        expect(rows.length).toBeGreaterThan(20);
        expect(rows.filter((reference) => reference.broken > 0)).toEqual([]);
      } finally {
        await c.query('rollback');
      }
    });
  });
});
