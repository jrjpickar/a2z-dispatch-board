// Backfill from the Netlify database (source) into the core database (target), both PGlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { backfill } from '../lib/backfill.mjs';

const wrap = e => {
  const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows;
  sql.unsafe = async (text, params = []) => (await e.query(text, params)).rows;
  return sql;
};
const ddl = `
  create table job_shared_state (job_id text primary key, data jsonb not null default '{}'::jsonb, active boolean not null default true, version integer not null default 0, updated_at timestamptz not null default now());
  create table dispatch_activity (id bigserial primary key, at timestamptz not null default now(), action text not null);
  create table dispatch_only_source (k text primary key);`;
async function pair() {
  const src = new PGlite(), dst = new PGlite();
  await src.exec(ddl);
  await dst.exec('create schema dispatch; set search_path = dispatch, public;' + ddl.replace(/create table dispatch_only_source \(k text primary key\);/, ''));
  await dst.exec('set search_path = dispatch, public');
  return { src, dst, s: wrap(src), d: wrap(dst) };
}
const opts = { sourceSchema: 'public', targetSchema: 'dispatch' };

test('copies jobs and activity, keeps JSON and timestamps, fixes the id sequence', async () => {
  const { src, dst, s, d } = await pair();
  await src.exec(`insert into job_shared_state values ('j1','{"reportDate":"2026-12-03","crew":[{"n":"Dee"}]}',true,4,'2026-12-01T10:00:00Z'), ('j2','{}',false,1,now());
    insert into dispatch_activity (id, action) values (7,'save'), (9,'complete');`);
  const r = await backfill(s, d, { ...opts });
  assert.equal(r.ok, true);
  assert.deepEqual(r.skipped, ['dispatch_only_source']);
  const [row] = (await dst.query(`select * from job_shared_state where job_id='j1'`)).rows;
  assert.deepEqual(row.data, { reportDate: '2026-12-03', crew: [{ n: 'Dee' }] });
  assert.equal(row.version, 4);
  assert.equal(new Date(row.updated_at).toISOString(), '2026-12-01T10:00:00.000Z');
  await dst.query(`insert into dispatch_activity (action) values ('next')`);
  assert.equal((await dst.query(`select max(id)::int as m from dispatch_activity`)).rows[0].m, 10);
});

test('running again inserts nothing and never overwrites newer core rows', async () => {
  const { src, dst, s, d } = await pair();
  await src.exec(`insert into job_shared_state (job_id, data, version) values ('j1','{"v":"old"}',1)`);
  await backfill(s, d, { ...opts });
  await dst.query(`update job_shared_state set data='{"v":"new"}', version=2 where job_id='j1'`);
  const again = await backfill(s, d, { ...opts });
  assert.equal(again.tables.find(t => t.table === 'job_shared_state').inserted, 0);
  assert.equal((await dst.query(`select data->>'v' as v from job_shared_state`)).rows[0].v, 'new');
});

test('refresh mode overwrites with the source; dry run changes nothing', async () => {
  const { src, dst, s, d } = await pair();
  await src.exec(`insert into job_shared_state (job_id, data, version) values ('j1','{"v":"src"}',3)`);
  await dst.query(`insert into job_shared_state (job_id, data, version) values ('j1','{"v":"stale"}',1)`);
  const dry = await backfill(s, d, { ...opts, dryRun: true });
  assert.equal(dry.tables.find(t => t.table === 'job_shared_state').source, 1);
  assert.equal((await dst.query(`select data->>'v' as v from job_shared_state`)).rows[0].v, 'stale');
  await backfill(s, d, { ...opts, mode: 'refresh' });
  assert.equal((await dst.query(`select data->>'v' as v from job_shared_state`)).rows[0].v, 'src');
});

test('more rows than one batch, and a bad mode is refused', async () => {
  const { src, dst, s, d } = await pair();
  await src.exec(`insert into job_shared_state (job_id) select 'j' || g from generate_series(1, 450) g`);
  const r = await backfill(s, d, { ...opts });
  assert.equal(r.tables.find(t => t.table === 'job_shared_state').targetAfter, 450);
  await assert.rejects(backfill(s, d, { ...opts, mode: 'nuke' }), /mode must be/);
});

test('core db refuses to start when search_path is not dispatch', async () => {
  const { assertDispatchSchema } = await import('../netlify/functions/db.mjs');
  const e = new PGlite();
  await assert.rejects(assertDispatchSchema(wrap(e)), /search_path must start with "dispatch"/);
  await e.exec('create schema dispatch; set search_path = dispatch, public');
  await assertDispatchSchema(wrap(e));
});
