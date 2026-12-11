// Health false-warning regressions (from the 2026-12-11 health report):
// acknowledged GHL rows, idle on-demand rosters and closed phone apps must not warn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
function adapter(e) {
  const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows;
  sql.json = JSON.stringify; sql.unsafe = async q => (await e.query(q)).rows;
  sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql;
}
const sql = adapter(pg);
const { ensureSchema } = await import('../netlify/functions/db.mjs');
const { runCheck } = await import('../lib/health.mjs');
const ago = min => new Date(Date.now() - min * 60000).toISOString();
async function shift(id, cinMin, locMin) {
  await sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, clock_in, clock_out, last_loc, summary)
    values (${id}, ${'phone:' + id}, ${id}, '', 'j1', ${sql.json({ at: ago(cinMin), lat: 33, lng: -117 })}, null, ${sql.json({ at: ago(locMin), lat: 33, lng: -117 })}, null)`;
}
test.before(() => ensureSchema(sql));

test('crm: acknowledged rows pass; only stuck pending rows warn, split failed/waiting', async () => {
  await sql`insert into dispatch_crm_sync (job_id, pending, last_error, updated_at) values ('ack', false, 'Acknowledged by Owner', now() - interval '2 days')`;
  await sql`insert into dispatch_crm_sync (job_id, pending, last_error, updated_at) values ('fresh', true, null, now())`;
  assert.equal((await runCheck('crm', sql)).status, 'pass');
  await sql`insert into dispatch_crm_sync (job_id, pending, last_error, updated_at) values ('bad', true, 'GHL 401', now() - interval '1 hour')`;
  const r = await runCheck('crm', sql);
  assert.equal(r.status, 'warn'); assert.match(r.detail, /^1 GHL updates failed; 0 still waiting/); assert.ok(r.fix);
});

test('feeds: idle asset roster (930 min) passes; jobs feed over 1 hour or roster over 1 day warns', async () => {
  await sql`insert into dispatch_feed_cache (key, data, updated_at) values ('ghl-jobs', '[]'::jsonb, now() - interval '1 minute')`;
  await sql`insert into dispatch_roster_cache (kind, data, updated_at) values ('assets', '[]'::jsonb, now() - interval '930 minutes')`;
  const ok = await runCheck('feeds', sql);
  assert.equal(ok.status, 'pass'); assert.match(ok.detail, /assets: 16 h old/); assert.equal(ok.fix, undefined);
  await sql`update dispatch_roster_cache set updated_at = now() - interval '25 hours' where kind = 'assets'`;
  const old = await runCheck('feeds', sql);
  assert.equal(old.status, 'warn'); assert.match(old.fix, /Logistics/);
});

test('clocks: closed phone app is reported but does not warn; 16+ hour shift warns with a fix', async () => {
  await shift('closed-app', 120, 90);
  const ok = await runCheck('clocks', sql);
  assert.equal(ok.status, 'pass'); assert.match(ok.detail, /open shifts: 1 \(1 with phone app closed or offline\)/);
  await shift('forgot', 17 * 60, 17 * 60);
  const long = await runCheck('clocks', sql);
  assert.equal(long.status, 'warn'); assert.match(long.detail, /shifts open 16\+ hours: 1/); assert.match(long.fix, /^Jobs Scheduled > Time Clock/);
});

test('signins: refused tries grouped by phone', async () => {
  assert.equal((await runCheck('signins', sql)).status, 'pass');
  for (let i = 0; i < 3; i++) await sql`insert into field_app_signins (driver_key, phone, ok, reason) values ('phone:+15550000001', '+15550000001', false, 'Not enabled')`;
  await sql`insert into field_app_signins (driver_key, phone, ok, reason) values ('phone:+15550000002', '+15550000002', false, 'Not enabled')`;
  const r = await runCheck('signins', sql);
  assert.equal(r.status, 'warn'); assert.match(r.detail, /^4 refused sign-in tries from 2 phones/);
});
