import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
let failMoves = false;
function adapter(e) {
  const sql = async (s, ...v) => {
    if (failMoves && s.join('').includes('from logistics_move_state')) throw new Error('moves down');
    return (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows;
  };
  sql.json = JSON.stringify; sql.unsafe = async q => (await e.query(q)).rows;
  sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql;
}
const sql = adapter(pg), real = await import('../netlify/functions/db.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema: real.ensureSchema } });
process.env.SESSION_SECRET = 'routes-test-session-secret'; process.env.API_AUTH_ENFORCE = 'on';
const { signSession } = await import('../lib/session.mjs');
const { mutateMove } = await import('../lib/state.mjs');
const { default: clock } = await import('../netlify/functions/time-clock.mjs');
const { driverDays } = await import('../lib/time-clock-routes.mjs');
const session = signSession({ id: 'user', name: 'User' }, 'user_id');
const DAY = '2026-12-01', PHONE = '2025550101';
const get = async () => { const r = await clock(new Request(`https://board.test/api/time-clock?day=${DAY}`, { headers: { 'x-a2z-session': session } })); return { status: r.status, data: await r.json() }; };
const shift = (id, job, key = 'phone:' + PHONE, name = 'Sample Driver', phone = '+1' + PHONE) => sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, clock_in, clock_out)
  values (${id}, ${key}, ${name}, ${phone}, ${job}, ${sql.json({ at: DAY + 'T15:00:00.000Z' })}, ${sql.json({ at: DAY + 'T23:00:00.000Z' })})`;
const move = (id, data) => sql`insert into logistics_move_state (move_id, data) values (${id}, ${sql.json(data)})`;
const driver = { driverName: 'Sample Driver', driverPhone: PHONE };

test('Time Clock returns each driver\'s routes, stops and worksheet for the day', async () => {
  await real.ensureSchema(sql);
  await shift('a', 'job-1'); await shift('b', 'driver-route:clocked');
  await shift('c', 'job-1', 'phone:2025550109', 'Laborer', '2025550109');
  const stops = [{ id: '1', type: 'pickup', address: '1 Yard', completedAt: DAY + 'T18:00:00.000Z' }, { id: '2', type: 'dropoff', address: '2 Site', completedAt: '' }];
  await move('assigned', { ...driver, scheduledDate: DAY, scheduledTime: '08:00', clientName: 'Client', stops });
  await move('clocked', { scheduledDate: DAY, scheduledTime: '10:00', driverName: 'Someone Else' });
  await move('other-day', { ...driver, scheduledDate: '2026-12-02' });
  await move('other-phone', { driverName: 'Sample Driver', driverPhone: '2025550102', scheduledDate: DAY });
  await sql`insert into driver_worksheet_days (worker_key, day, worksheet_id, rows) values (${'phone:' + PHONE}, ${DAY}, 'w', ${sql.json([
    { id: 'r', action: 'drop_off', address: '9 Extra', unscheduled: true, tons: '2.5', dumpFee: '80', paymentMethod: 'cash', receiptIds: ['x'] }, { id: 'blank' }])})`;
  const { status, data } = await get();
  assert.equal(status, 200); assert.equal(data.routesError, false);
  assert.deepEqual(Object.keys(data.drivers), ['phone:' + PHONE], 'laborers get no route block');
  const mine = data.drivers['phone:' + PHONE];
  assert.deepEqual(mine.routes.map(r => [r.moveId, r.clocked]), [['assigned', false], ['clocked', true]]);
  assert.deepEqual(mine.routes[0].stops.map(s => [s.address, !!s.completedAt]), [['1 Yard', true], ['2 Site', false]]);
  assert.equal(mine.worksheet.rows.length, 1); assert.equal(mine.worksheet.rows[0].unscheduled, true); assert.equal(mine.worksheet.rows[0].receipts, 1);
  assert.ok(!/dumpFee|paymentMethod/.test(JSON.stringify(data)), 'no payment detail on the Time Clock');
});

test('a completed route still shows after closing clears its driver; a cancelled one does not', async () => {
  const before = { ...driver, scheduledDate: DAY, scheduledTime: '06:00', status: 'assigned', stops: [{ id: '1', type: 'delivery', address: '3 Done' }] };
  const done = mutateMove({ data: before }, { action: 'complete' }).data;
  assert.equal(done.driverName, '');
  await move('done', done); await move('cancelled', mutateMove({ data: before }, { action: 'cancel' }).data);
  const ids = (await get()).data.drivers['phone:' + PHONE].routes.map(r => r.moveId);
  assert.ok(ids.includes('done')); assert.ok(!ids.includes('cancelled'));
});

test('two workers with one name are not given each other\'s name-only routes', () => {
  const shifts = ['2025550101', '2025550102'].map(p => ({ worker_key: 'phone:' + p, worker_phone: p, worker_name: 'Same Name', job_id: 'j' }));
  const moves = [{ moveId: 'm', driverName: 'Same Name', scheduledDate: DAY }];
  assert.deepEqual(driverDays(shifts, moves, [], DAY), {});
  assert.equal(driverDays(shifts.slice(0, 1), moves, [], DAY)['phone:2025550101'].routes.length, 1);
});

test('a route lookup failure keeps the punches and is reported, not shown as no routes', async () => {
  failMoves = true;
  try { const { status, data } = await get(); assert.equal(status, 200); assert.equal(data.shifts.length, 3); assert.equal(data.routesError, true); }
  finally { failMoves = false; }
});
