// Exercise migrated state through the real database selector, writes, and worker feed.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
await pg.exec('create schema dispatch; set search_path = dispatch, public');
function adapter(e) {
  const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows;
  sql.json = JSON.stringify;
  sql.begin = cb => e.transaction(tx => cb(adapter(tx)));
  return sql;
}
const sql = adapter(pg), connections = [];
process.env.USE_CORE_STATE = 'true';
process.env.USE_CORE_STORAGE = 'true';
process.env.CORE_DB_URL = 'postgres://test:password@pooler.test:6543/postgres';
process.env.DRIVER_TOKEN_SECRET = 'test-only-secret';
mock.module('postgres', { defaultExport: (url, options) => {
  assert.equal(url, process.env.CORE_DB_URL, 'server reads and writes must use Supabase');
  connections.push(options);
  return sql;
} });
mock.module('@netlify/database', { namedExports: { getConnectionString: () => { throw new Error('Must not read Netlify after cutover'); } } });
const { db, ensureSchema } = await import('../netlify/functions/db.mjs');
const { coreSql } = await import('../lib/core-store.mjs');
const { saveState } = await import('../lib/store.mjs');
const { signDriverToken } = await import('../lib/driver-token.mjs');
const { default: feed } = await import('../netlify/functions/driver-moves.mjs');
const worker = { name: 'Ana Lopez', phone: '+15550000001' };
const token = signDriverToken({ ...worker, driverKey: 'phone:5550000001' });
const read = async () => {
  const response = await feed(new Request('https://board.test/api/driver-moves', { headers: { authorization: `Bearer ${token}` } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
};

test('Supabase assignment, schedule edit, and removal reach the worker without a backfill', async () => {
  await ensureSchema(db());
  await sql`insert into dispatch_driver_codes (driver_key, name, phone) values ('phone:5550000001', ${worker.name}, ${worker.phone})`;
  await saveState(db(), 'job', { action: 'assign', jobId: 'migrated-job', expectedVersion: 0,
    requestId: 'migration-assign-001', crewChanges: [worker], reportDate: '2026-12-11', reportTime: '07:00', reportEndDate: '2026-12-11', reportEndTime: '15:00' });
  assert.equal((await read()).jobs[0].reportTime, '07:00');
  await saveState(db(), 'job', { action: 'save_times', jobId: 'migrated-job', expectedVersion: 1,
    requestId: 'migration-times-001', reportDate: '2026-12-12', reportTime: '08:00', reportEndDate: '2026-12-12', reportEndTime: '16:00' });
  const updated = (await read()).jobs;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].reportDate, '2026-12-12');
  assert.equal(updated[0].reportTime, '08:00');
  assert.equal((await sql`select count(*)::int as n from dispatch.job_shared_state`)[0].n, 1);
  await saveState(db(), 'job', { action: 'remove', jobId: 'migrated-job', expectedVersion: 2,
    requestId: 'migration-remove-001', removedWorkers: [worker] });
  assert.deepEqual((await read()).jobs, []);
});

test('both Supabase clients disable named statements and pipelining for the transaction pooler', () => {
  coreSql();
  assert.equal(connections.length, 2);
  for (const options of connections) {
    assert.equal(options.prepare, false);
    assert.equal(options.max_pipeline, 0);
  }
});
test.after(() => pg.close());
