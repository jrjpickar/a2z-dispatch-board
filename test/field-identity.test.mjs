// One person, one identity in the field app clock: a worker who signs in by phone and by
// name sees the same open shift and can clock out from either. Two workers who share a name
// are never merged. Also checks the efficient driver-moves query returns exactly what the
// old read-everything-then-filter code returned.
import test, { mock } from 'node:test'; import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
function adapter(e) { const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows; sql.json = JSON.stringify; sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql; }
const real = await import('../netlify/functions/db.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => adapter(pg), ensureSchema: real.ensureSchema } });
process.env.DRIVER_TOKEN_SECRET = 'test-driver-secret'; process.env.SESSION_SECRET = 'test-secret';
delete process.env.GOOGLE_MAPS_API_KEY;
const { signDriverToken, matchesWorker, matchesDriver, identityKeys } = await import('../lib/driver-token.mjs');
const { jobRecord, moveRecord } = await import('../lib/store.mjs');
const fc = await import('../lib/field-clock.mjs');
const { default: clockHandler } = await import('../netlify/functions/field-clock.mjs');
const { default: movesHandler } = await import('../netlify/functions/driver-moves.mjs');
const sql = adapter(pg);
const PIN = { lat: 33.64095, lng: -117.91462 };
globalThis.fetch = async url => {
  url = String(url);
  if (url.includes('geocoding.geo.census.gov')) return Response.json({ result: { addressMatches: [{ coordinates: { x: PIN.lng, y: PIN.lat } }] } });
  return Response.json({ ok: true });
};
const call = async (token, body, method = 'POST') => {
  const bg = [];
  const req = new Request('https://board.test/api/field-clock', { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  const res = await clockHandler(req, { waitUntil: p => bg.push(p) });
  await Promise.all(bg);
  return { status: res.status, data: await res.json() };
};
const moves = async token => { const res = await movesHandler(new Request('https://board.test/api/driver-moves', { headers: { authorization: 'Bearer ' + token } })); return { status: res.status, data: await res.json() }; };
const SIG = 'data:image/png;base64,' + 'iVBORw0KGgo'.padEnd(800, 'A');
const SIGN = { breaks: 'certified', locationConsent: true, signature: SIG, work: 'Demo work', location: { ...PIN, acc: 30 } };
let n = 0; const rid = () => 'idreq' + Date.now().toString(36) + (++n).toString().padStart(4, '0');
const today = fc.pacificDay();
const job = (id, crew) => sql`insert into job_shared_state (job_id, version, active, data) values (${id}, 1, true, ${JSON.stringify({ jobAddress: id + ' Main St', reportDate: today, reportTime: '07:00', crew })}) on conflict (job_id) do nothing`;

const anaPhone = signDriverToken({ driverKey: 'phone:5550000001', name: 'Ana Lopez', phone: '+15550000001' });
const anaName = signDriverToken({ driverKey: 'name:ana lopez', name: 'Ana Lopez', phone: '' });

test('phone and name sign ins share one open shift', async () => {
  await real.ensureSchema(sql);
  await sql`insert into dispatch_driver_codes (driver_key, name, phone) values ('phone:5550000001', 'Ana Lopez', '+15550000001')`;
  await job('ja', [{ name: 'Ana Lopez', phone: '+15550000001' }]);
  let r = await call(anaPhone, { op: 'clockIn', jobId: 'ja', requestId: rid(), location: { ...PIN, acc: 30 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const [row] = await sql`select worker_key, worker_phone from field_shifts where job_id = 'ja'`;
  assert.equal(row.worker_key, 'phone:5550000001');
  r = await call(anaName, null, 'GET');
  assert.equal(r.data.open?.jobId, 'ja', 'the name sign in sees the shift clocked in by phone');
  r = await call(anaName, { op: 'clockIn', jobId: 'ja', requestId: rid(), location: { ...PIN, acc: 30 } });
  assert.equal(r.status, 409, 'cannot clock in a second time through the other sign in');
  r = await call(anaName, { op: 'clockOut', requestId: rid(), ...SIGN });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call(anaPhone, null, 'GET');
  assert.equal(r.data.open, null, 'clocked out for both sign ins');
  // and the other way round: clock in by name, out by phone
  r = await call(anaName, { op: 'clockIn', jobId: 'ja', requestId: rid(), location: { ...PIN, acc: 30 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const rows = await sql`select worker_key, worker_phone from field_shifts where job_id = 'ja' order by created_at`;
  assert.equal(rows[1].worker_key, 'phone:5550000001', 'a name sign in saves under the phone key when exactly one worker has that name');
  assert.equal(rows[1].worker_phone, '+15550000001');
  r = await call(anaPhone, { op: 'clockOut', requestId: rid(), ...SIGN });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test('a shift saved before the keys were joined is still found, and a forgotten duplicate is closed', async () => {
  const old = new Date(Date.now() - 20 * 3600000).toISOString();
  const punch = { at: old, lat: PIN.lat, lng: PIN.lng, acc: 30, status: 'onsite', dist: 5 };
  await sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, job_address, clock_in, last_loc, trail, created_at) values ('shift-legacy1', 'name:ana lopez', 'Ana Lopez', '', 'ja', 'ja Main St', ${JSON.stringify(punch)}, ${JSON.stringify(punch)}, '[]', ${old})`;
  let r = await call(anaPhone, null, 'GET');
  assert.equal(r.data.open?.id, 'shift-legacy1', 'the phone sign in finds the name keyed shift');
  r = await call(anaPhone, { op: 'clockIn', jobId: 'ja', requestId: rid(), location: { ...PIN, acc: 30 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const [closed] = await sql`select clock_out from field_shifts where id = 'shift-legacy1'`;
  assert.ok(closed.clock_out, 'the forgotten 20 hour shift was closed at the new clock in');
  const open = await sql`select id from field_shifts where clock_out is null`;
  assert.equal(open.length, 1);
});

test('two workers with the same name are not merged', async () => {
  await sql`delete from field_shifts`;
  await sql`insert into dispatch_driver_codes (driver_key, name, phone) values ('phone:5550000009', 'Ana Lopez', '+15550000009')`;
  const keys = await identityKeys(sql, { driverKey: 'name:ana lopez', name: 'Ana Lopez', phone: '' });
  assert.ok(!keys.keys.some(k => k.startsWith('phone:')), 'two phones share the name: a name sign in links to neither');
  assert.equal(keys.canonical, 'name:ana lopez');
  const other = signDriverToken({ driverKey: 'phone:5550000009', name: 'Ana Lopez', phone: '+15550000009' });
  await job('jb', [{ name: 'Someone Else', phone: '+15550000009' }]);
  const r = await call(other, { op: 'clockIn', jobId: 'jb', requestId: rid(), location: { ...PIN, acc: 30 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await call(anaPhone, null, 'GET')).data.open, null, 'the other Ana is not on my clock');
});

// ---------- driver-moves: same answer as before, less read ----------
test('driver-moves: the SQL cut returns exactly what the old full scan returned', async () => {
  await sql`delete from job_shared_state`; await sql`delete from logistics_move_state`;
  const crews = {
    a1: [{ name: 'Ana Lopez', phone: '(555) 000-0001' }], a2: [{ name: ' ANA LOPEZ ', phone: '' }, { name: 'Bo Diaz' }],
    a3: [{ name: 'Someone', phone: '+1 555-000-0001' }], a4: [{ name: 'José Núñez' }], a5: [{ name: 'JOSÉ NÚÑEZ', phone: '555.000.0077' }],
    a6: [{ name: '李雷' }], a7: 'not an array', a8: [], a9: [{ name: 'Bo Diaz', phone: '5550000002' }], a10: [{ name: 'Ana  Lopez' }], a11: [{ phone: 555 }]
  };
  for (const [id, crew] of Object.entries(crews)) await sql`insert into job_shared_state (job_id, version, active, data) values (${id}, 1, true, ${JSON.stringify({ jobAddress: id, reportDate: today, crew })})`;
  await sql`insert into job_shared_state (job_id, version, active, data) values ('closed', 1, false, ${JSON.stringify({ jobAddress: 'closed', crew: [{ name: 'Ana Lopez' }] })})`;
  const mv = {
    m1: { driverName: 'Ana Lopez', status: 'assigned' }, m2: { driverPhone: '555-000-0001', status: 'scheduled' }, m3: { driverName: 'Ana Lopez', status: 'completed' },
    m4: { driverName: 'Ana Lopez', status: 'cancelled' }, m5: { driverName: 'Ana Lopez', active: false }, m6: { driverName: '李雷', status: 'assigned' }, m7: { driverName: 'Bo Diaz' }, m8: { driverPhone: '+15550000001' }
  };
  for (const [id, d] of Object.entries(mv)) await sql`insert into logistics_move_state (move_id, version, data) values (${id}, 1, ${JSON.stringify(d)})`;
  const identities = [
    { driverKey: 'phone:5550000001', name: 'Ana Lopez', phone: '+15550000001' }, { driverKey: 'name:ana lopez', name: 'Ana Lopez', phone: '' },
    { driverKey: 'name:josé núñez', name: 'José Núñez', phone: '' }, { driverKey: 'phone:5550000077', name: 'josé núñez', phone: '5550000077' },
    { driverKey: 'name:李雷', name: '李雷', phone: '' }, { driverKey: 'phone:5550000002', name: '', phone: '+15550000002' }, { driverKey: 'name:nobody', name: 'Nobody', phone: '' }
  ];
  for (const i of identities) await sql`insert into dispatch_driver_codes (driver_key, name, phone) values (${i.driverKey}, ${i.name}, ${i.phone}) on conflict (driver_key) do nothing`; // all enabled
  const allJobs = (await sql`select * from job_shared_state order by updated_at desc`).map(jobRecord);
  const allMoves = (await sql`select * from logistics_move_state order by updated_at desc`).map(moveRecord);
  for (const identity of identities) {
    const token = signDriverToken(identity);
    const r = await moves(token);
    assert.equal(r.status, 200);
    const wantJobs = allJobs.filter(j => j.active !== false && matchesWorker(j, identity)).map(j => j.jobId).sort();
    const wantMoves = allMoves.filter(m => m.active !== false && !/complete|cancel/.test(m.status || '') && matchesDriver(m, identity)).map(m => m.moveId).sort();
    assert.deepEqual(r.data.jobs.map(j => j.jobId).sort(), wantJobs, 'jobs for ' + identity.driverKey);
    assert.deepEqual(r.data.routes.map(m => m.moveId).sort(), wantMoves, 'routes for ' + identity.driverKey);
  }
  const ana = await moves(signDriverToken(identities[0]));
  assert.ok(ana.data.jobs.length === 3 && ana.data.routes.length === 3, 'the comparison is not trivially empty');
});
