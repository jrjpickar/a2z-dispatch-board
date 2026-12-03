// Revoking Field App access: a revoked worker is refused on the very next request (not when
// the token expires), revoke removes the row however it is keyed, and a shift the worker left
// open is closed so it does not stay on the clock forever.
import test, { mock } from 'node:test'; import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
function adapter(e) { const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows; sql.json = JSON.stringify; sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql; }
const real = await import('../netlify/functions/db.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => adapter(pg), ensureSchema: real.ensureSchema } });
process.env.DRIVER_TOKEN_SECRET = 'test-driver-secret'; process.env.SESSION_SECRET = 'test-secret';
delete process.env.GOOGLE_MAPS_API_KEY;
const { signDriverToken } = await import('../lib/driver-token.mjs');
const { revokeDriverAccess, driverEnabled, shiftKeysOf } = await import('../lib/driver-access.mjs');
const { closeShiftsOnRevoke } = await import('../lib/clock-runs.mjs');
const fc = await import('../lib/field-clock.mjs');
const { default: clockHandler } = await import('../netlify/functions/field-clock.mjs');
const { default: movesHandler } = await import('../netlify/functions/driver-moves.mjs');
const { default: requestHandler } = await import('../netlify/functions/field-request.mjs');
const { default: stopHandler } = await import('../netlify/functions/driver-stop-action.mjs');
const sql = adapter(pg);
const PIN = { lat: 33.64095, lng: -117.91462 };
let makeRuns = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.includes('geocoding.geo.census.gov')) return Response.json({ result: { addressMatches: [{ coordinates: { x: PIN.lng, y: PIN.lat } }] } });
  if (url.includes('hook.us2.make.com')) { makeRuns.push(JSON.parse(init.body)); return Response.json({ ok: true }); }
  return Response.json({ ok: true });
};
const enable = (key, name, phone) => sql`insert into dispatch_driver_codes (driver_key, name, phone) values (${key}, ${name}, ${phone}) on conflict (driver_key) do nothing`;
const keysLeft = async () => (await sql`select driver_key from dispatch_driver_codes order by driver_key`).map(r => r.driver_key);
const get = (handler, token, url, method = 'GET', body) => handler(new Request('https://board.test' + url, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }), { waitUntil: () => {} }).then(async r => ({ status: r.status, data: await r.json() }));

test('revoke removes the row however it is keyed', async () => {
  await real.ensureSchema(sql);
  await sql`delete from dispatch_driver_codes`;
  // enabled by name (no phone yet); the board roster now has a phone for them
  await enable('name:bo diaz', 'Bo Diaz', '');
  let removed = await revokeDriverAccess(sql, { name: 'Bo Diaz', phone: '(555) 000-0002' });
  assert.deepEqual(removed.map(r => r.driver_key), ['name:bo diaz'], 'name keyed row removed when the roster has a phone');
  // enabled by phone; revoke arrives with the phone in another format
  await enable('phone:5550000001', 'Ana Lopez', '+15550000001');
  removed = await revokeDriverAccess(sql, { name: 'Ana L.', phone: '555-000-0001' });
  assert.equal(removed.length, 1, 'matched by phone number');
  // revoke by name only: removes the one worker with that name, but never guesses between two
  await enable('phone:5550000003', 'Cy Park', '+15550000003');
  removed = await revokeDriverAccess(sql, { name: 'cy park', phone: '' });
  assert.equal(removed.length, 1, 'one worker with that name');
  await enable('phone:5550000004', 'Di Wu', '+15550000004'); await enable('phone:5550000005', 'Di Wu', '+15550000005');
  removed = await revokeDriverAccess(sql, { name: 'Di Wu', phone: '' });
  assert.equal(removed.length, 0, 'two workers share the name and no phone was given: nobody removed');
  removed = await revokeDriverAccess(sql, { name: 'Di Wu', phone: '5550000005' });
  assert.deepEqual(removed.map(r => r.driver_key), ['phone:5550000005'], 'the phone picks the right one');
  assert.deepEqual(await keysLeft(), ['phone:5550000004'], 'the other Di Wu keeps access');
  assert.deepEqual(await revokeDriverAccess(sql, {}), [], 'nothing to match');
});

test('a revoked worker is refused on every field app endpoint right away', async () => {
  await sql`delete from dispatch_driver_codes`; await sql`delete from field_shifts`; await sql`delete from job_shared_state`;
  await enable('phone:5550000001', 'Ana Lopez', '+15550000001');
  const ana = signDriverToken({ driverKey: 'phone:5550000001', name: 'Ana Lopez', phone: '+15550000001' });
  const anaByName = signDriverToken({ driverKey: 'name:ana lopez', name: 'Ana Lopez', phone: '' });
  assert.equal((await get(movesHandler, ana, '/api/driver-moves')).status, 200);
  assert.equal((await get(clockHandler, ana, '/api/field-clock')).status, 200);
  assert.equal((await get(movesHandler, anaByName, '/api/driver-moves')).status, 200, 'a name sign in of the same worker is enabled too');
  await revokeDriverAccess(sql, { name: 'Ana Lopez', phone: '+15550000001' });
  for (const token of [ana, anaByName]) {
    assert.equal((await get(movesHandler, token, '/api/driver-moves')).status, 401);
    assert.equal((await get(clockHandler, token, '/api/field-clock')).status, 401);
    assert.equal((await get(clockHandler, token, '/api/field-clock', 'POST', { op: 'ping', location: { ...PIN, acc: 20 } })).status, 401);
    assert.equal((await get(requestHandler, token, '/api/field-request', 'POST', { requestId: 'abcdefgh1234', message: 'hi' })).status, 401);
    assert.equal((await get(stopHandler, token, '/api/driver-stop-action', 'POST', { moveId: 'm', stopId: 's' })).status, 401);
  }
  assert.equal(await driverEnabled(sql, { driverKey: 'phone:5550000001', name: 'Ana Lopez', phone: '+15550000001' }), false);
});

test('revoking closes a shift the worker left open', async () => {
  await sql`delete from dispatch_driver_codes`; await sql`delete from field_shifts`;
  await enable('phone:5550000001', 'Ana Lopez', '+15550000001');
  const ana = signDriverToken({ driverKey: 'phone:5550000001', name: 'Ana Lopez', phone: '+15550000001' });
  await sql`insert into job_shared_state (job_id, version, active, data) values ('jr', 1, true, ${JSON.stringify({ jobAddress: '1 Main St', reportDate: fc.pacificDay(), crew: [{ name: 'Ana Lopez', phone: '+15550000001' }] })})`;
  const bg = []; makeRuns = [];
  const res = await clockHandler(new Request('https://board.test/api/field-clock', { method: 'POST', headers: { authorization: 'Bearer ' + ana, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'clockIn', jobId: 'jr', requestId: 'revokereq0001', location: { ...PIN, acc: 30 } }) }), { waitUntil: p => bg.push(p) });
  assert.equal(res.status, 200); await Promise.all(bg);
  const removed = await revokeDriverAccess(sql, { name: 'Ana Lopez', phone: '+15550000001' });
  const bg2 = [];
  const closed = await closeShiftsOnRevoke(sql, shiftKeysOf(removed), { waitUntil: p => bg2.push(p) });
  await Promise.all(bg2);
  assert.equal(closed, 1);
  const [shift] = await sql`select clock_out, summary from field_shifts`;
  const out = typeof shift.clock_out === 'string' ? JSON.parse(shift.clock_out) : shift.clock_out, summary = typeof shift.summary === 'string' ? JSON.parse(shift.summary) : shift.summary;
  assert.equal(out.autoClosed, true); assert.match(summary.notes, /access was removed/);
  assert.ok(makeRuns.some(r => r.action === 'clockOut' && r.autoClosed === true), 'Make got a clockOut run flagged autoClosed');
  assert.equal(await closeShiftsOnRevoke(sql, shiftKeysOf(removed)), 0, 'nothing left to close');
});
