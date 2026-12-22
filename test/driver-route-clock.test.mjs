import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
function adapter(engine) {
  const sql = async (parts, ...values) => (await engine.query(parts.reduce((query, part, index) => query + (index ? '$' + index : '') + part, ''), values)).rows;
  sql.json = JSON.stringify;
  sql.begin = action => engine.transaction(tx => action(adapter(tx)));
  return sql;
}

const sql = adapter(pg);
const { ensureSchema } = await import('../netlify/functions/db.mjs');
const { pacificDay } = await import('../lib/field-clock.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema } });
mock.module('../lib/clock-runs.mjs', { namedExports: { sendClockRun() {}, autoClose() {} } });
process.env.DRIVER_TOKEN_SECRET = 'driver-fixture-token';
const { signDriverToken } = await import('../lib/driver-token.mjs');
const { default: handler } = await import('../netlify/functions/field-clock.mjs');

test('a roster driver can clock in on an assigned route and clock out with laborer sign-off', async () => {
  const phone = '2025550101', key = 'phone:' + phone;
  await ensureSchema(sql);
  await sql`insert into dispatch_driver_codes (driver_key, name, phone) values (${key}, 'Sample Driver', ${phone})`;
  const move = { driverName: 'Sample Driver', driverPhone: phone, scheduledDate: pacificDay() };
  await sql`insert into logistics_move_state (move_id, data) values ('route-1', ${sql.json(move)}), ('route-2', ${sql.json({ ...move, driverPhone: '2025550102' })})`;
  const token = signDriverToken({ driverKey: key, name: 'Sample Driver', phone });
  const location = { lat: 33.64, lng: -117.91, acc: 20 };
  async function call(body) {
    const response = await handler(new Request('https://example.test/api/field-clock', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ location, ...body })
    }));
    return { status: response.status, body: await response.json() };
  }

  const clockIn = { op: 'clockIn', jobId: 'driver-route:route-1', requestId: 'test-clock-in' };
  assert.equal((await call(clockIn)).status, 403, 'Field App access alone does not grant driver privileges');
  await sql`insert into dispatch_roster_cache (kind, data) values ('drivers', ${sql.json({ drivers: [{ name: 'Sample Driver', phone }] })})`;
  assert.equal((await call({ ...clockIn, jobId: 'driver-route:route-2' })).status, 403, 'same name cannot override a different assigned phone');
  assert.equal((await call(clockIn)).body.code, 'mileage_photo_required', 'a mileage photo comes first (test/truck-mileage.test.mjs)');
  await sql`insert into truck_mileage_photos (shift_id, worker_key, job_id, mime_type, size_bytes) values (${'shift-' + clockIn.requestId}, ${key}, ${clockIn.jobId}, 'image/jpeg', 1)`;
  assert.equal((await call(clockIn)).body.open.jobId, clockIn.jobId);
  const signed = { op: 'clockOut', requestId: 'test-clock-out', work: 'Picked up a container',
    breaks: 'certified', locationConsent: true, signature: 'data:image/png;base64,' + 'iVBORw0KGgo'.padEnd(800, 'A') };
  assert.equal((await call({ ...signed, signature: '' })).status, 400);
  const closed = await call(signed);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.open, null);
  assert.ok(closed.body.recent[0].clockOut.at);
});
