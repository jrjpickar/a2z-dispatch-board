import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { saveState } from '../lib/store.mjs';
import { buildExport } from '../lib/metrics-export.mjs';
import { fillPins } from '../lib/job-pins.mjs';

const pg = new PGlite();
function adapter(engine) {
  const sql = async (strings, ...values) => (await engine.query(strings.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), values)).rows;
  sql.json = value => JSON.stringify(value);
  sql.begin = callback => engine.transaction(tx => callback(adapter(tx)));
  return sql;
}
const sql = adapter(pg);
await ensureSchema(sql);
const rid = () => crypto.randomUUID();
const day = offset => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
const book = (jobId, jobAddress, date) => saveState(sql, 'job', { jobId, action: 'create', jobType: 'hourly', jobAddress, reportDate: date, reportTime: '07:00', reportEndDate: date, reportEndTime: '15:00', expectedVersion: 0, requestId: rid() });
async function exported() {
  let missing = [];
  const out = await buildExport(sql, { onMissingPins: list => { missing = list; } });
  return { job: id => out.jobs.find(j => j.jobId === id), missing: missing.map(m => m.jobId) };
}

test('a job gets its pin after one lookup; a job with no match is not asked again and has no lat', async () => {
  await book('pin-far', '20 Sample Ave, Irvine', day(9));
  await book('pin-soon', '10 Sample St, Irvine', day(3));
  await book('pin-none', '30 Nowhere Rd', day(5));
  await book('pin-past', '40 Old St', day(-9));
  await book('pin-blank', '', day(3));
  let now = await exported();
  assert.deepEqual(now.missing, ['pin-soon', 'pin-none', 'pin-far'], 'soonest first; past and blank addresses are left out');
  assert.equal('lat' in now.job('pin-soon'), false);
  let missing = [];
  await buildExport(sql, { onMissingPins: list => { missing = list; } });
  const lookup = async address => (address.startsWith('30') ? { pin: null, retry: false } : { pin: { lat: 33.7, lng: -117.8 } });
  assert.equal(await fillPins(sql, missing, { lookup, pause: 0 }), 3);
  now = await exported();
  assert.deepEqual([now.job('pin-soon').lat, now.job('pin-soon').lng], [33.7, -117.8]);
  assert.equal('lat' in now.job('pin-none'), false);
  assert.deepEqual(now.missing, []);
});

test('a changed address drops the old pin and is looked up again; a lookup outage is retried', async () => {
  const [{ version }] = await sql`select version from job_shared_state where job_id = 'pin-soon'`;
  await saveState(sql, 'job', { jobId: 'pin-soon', action: 'update_details', jobAddress: '99 New St, Irvine', expectedVersion: version, requestId: rid() });
  let now = await exported();
  assert.equal('lat' in now.job('pin-soon'), false, 'never show the old place');
  assert.deepEqual(now.missing, ['pin-soon']);
  assert.equal(await fillPins(sql, [{ jobId: 'pin-soon', address: '99 New St, Irvine' }], { lookup: async () => ({ pin: null, retry: true }), pause: 0 }), 0);
  now = await exported();
  assert.deepEqual(now.missing, ['pin-soon']);
});

test('clockedIn counts open punches from the last day only', async () => {
  const shift = (id, job, hours, out) => sql`insert into field_shifts (id, worker_key, job_id, clock_in, clock_out, created_at) values (${id}, ${id}, ${job}, '{}'::jsonb, ${out}::jsonb, ${new Date(Date.now() - hours * 36e5).toISOString()})`;
  await shift('s1', 'pin-far', 1, null);
  await shift('s2', 'pin-far', 2, null);
  await shift('s3', 'pin-far', 3, '{}');
  await shift('s4', 'pin-none', 40, null);
  const now = await exported();
  assert.equal(now.job('pin-far').clockedIn, 2);
  assert.equal('clockedIn' in now.job('pin-none'), false);
});
