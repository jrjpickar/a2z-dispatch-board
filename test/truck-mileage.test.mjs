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
const files = { 'truck-mileage': new Map(), 'truck-mileage-archive': new Map() };
let archiveDown = false;
mock.module('@netlify/blobs', { namedExports: { getStore: ({ name }) => ({
  async set(key, blob) { if (archiveDown && name.endsWith('archive')) throw new Error('blobs down'); files[name].set(key, Buffer.from(await blob.arrayBuffer())); },
  async get(key) { const b = files[name].get(key); return b ? new Uint8Array(b).buffer : null; },
  async getMetadata(key) { return files[name].has(key) ? { metadata: {} } : null; },
  async delete(key) { files[name].delete(key); }
}) } });
const { ensureSchema } = await import('../netlify/functions/db.mjs');
const { pacificDay } = await import('../lib/field-clock.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema } });
let autoClosed = 0;
mock.module('../lib/clock-runs.mjs', { namedExports: { sendClockRun() {}, autoClose() { autoClosed++; } } });
process.env.DRIVER_TOKEN_SECRET = 'driver-fixture-token';
process.env.SESSION_SECRET = 'mileage-test-session-secret'; process.env.API_AUTH_ENFORCE = 'on';
const { signDriverToken } = await import('../lib/driver-token.mjs');
const { signSession } = await import('../lib/session.mjs');
const { default: clock } = await import('../netlify/functions/field-clock.mjs');
const { default: mileage } = await import('../netlify/functions/truck-mileage.mjs');
const { default: archive } = await import('../netlify/functions/truck-mileage-archive.mjs');
const { default: timeClock } = await import('../netlify/functions/time-clock.mjs');

const JPG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.from('mileage one')]);
const JPG2 = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.from('mileage two')]);
const person = (phone, name) => ({ phone, key: 'phone:' + phone, name, token: signDriverToken({ driverKey: 'phone:' + phone, name, phone }) });
const ana = person('2025550101', 'Ana Driver'), ben = person('2025550102', 'Ben Driver'), laborer = person('2025550103', 'Cy Laborer');
const ROUTE = 'driver-route:route-1';
const result = async r => ({ status: r.status, body: await r.json() });
const upload = (who, requestId, body = JPG, jobId = ROUTE) => mileage(new Request('https://board.test/api/truck-mileage?' + new URLSearchParams({ requestId, jobId }), { method: 'POST', headers: { ...(who ? { authorization: 'Bearer ' + who.token } : {}), 'content-type': 'image/jpeg' }, body })).then(result);
const clockIn = (who, requestId, jobId = ROUTE) => clock(new Request('https://board.test/api/field-clock', { method: 'POST', headers: { authorization: 'Bearer ' + who.token, 'content-type': 'application/json' },
  body: JSON.stringify({ op: 'clockIn', jobId, requestId, location: { lat: 33.64, lng: -117.91, acc: 20 } }) })).then(result);
const session = signSession({ id: 'user', name: 'User' }, 'user_id');
const board = (query, headers = { 'x-a2z-session': session }) => mileage(new Request('https://board.test/api/truck-mileage?' + query, { headers }));
const list = async query => (await result(await board(query))).body;

test.before(async () => {
  await ensureSchema(sql);
  for (const p of [ana, ben, laborer]) await sql`insert into dispatch_driver_codes (driver_key, name, phone) values (${p.key}, ${p.name}, ${p.phone})`;
  await sql`insert into dispatch_roster_cache (kind, data) values ('drivers', ${sql.json({ drivers: [ana, ben].map(({ name, phone }) => ({ name, phone })) })})`;
  const move = p => sql.json({ driverName: p.name, driverPhone: p.phone, scheduledDate: pacificDay(), clientName: 'Harbor', stops: [{ id: 's', address: '9 Dock St' }] });
  await sql`insert into logistics_move_state (move_id, data) values ('route-1', ${move(ana)}), ('route-2', ${move(ana)}), ('route-3', ${move(ben)})`;
  await sql`insert into job_shared_state (job_id, data) values ('job-1', ${sql.json({ reportDate: pacificDay(), crew: [{ id: 'c', name: laborer.name, phone: laborer.phone }] })})`;
});

test('upload checks: sign in, driver role, file type and size', async () => {
  assert.equal((await upload(null, 'request-000')).status, 401);
  assert.equal((await upload(laborer, 'request-000')).status, 403);
  assert.equal((await upload(ana, 'request-000', Buffer.from('<html>'))).status, 415);
  assert.equal((await upload(ana, 'request-000', Buffer.alloc(0))).status, 400);
  assert.equal((await upload(ana, 'request-000', Buffer.concat([JPG, Buffer.alloc(3.5 * 1024 * 1024)]))).status, 413);
  assert.equal((await upload(ana, 'request-000', JPG, 'job-1')).status, 400);
  assert.equal((await upload(ana, '../bad id', JPG)).status, 428);
  assert.equal(files['truck-mileage'].size, 0);
});

test('a route clock in is refused without this driver\'s fresh photo for this route', async () => {
  // A forgotten shift must not be closed by a clock in that is then refused.
  await sql`insert into field_shifts (id, worker_key, worker_name, job_id, clock_in) values ('shift-forgotten', ${ana.key}, ${ana.name}, 'job-9', ${sql.json({ at: new Date(Date.now() - 20 * 3600000).toISOString() })})`;
  const refused = await clockIn(ana, 'request-001');
  assert.equal(refused.status, 422); assert.equal(refused.body.code, 'mileage_photo_required'); assert.equal(autoClosed, 0);
  await sql`delete from field_shifts where id = 'shift-forgotten'`;
  await upload(ana, 'request-002', JPG, 'driver-route:route-2');
  assert.equal((await clockIn(ana, 'request-002')).status, 422, 'photo for another route');
  await upload(ben, 'request-003');
  assert.equal((await clockIn(ana, 'request-003')).status, 422, 'photo from another driver');
  assert.equal((await upload(ana, 'request-003')).status, 409, 'cannot overwrite another driver\'s photo');
  await upload(ana, 'request-004');
  await sql`update truck_mileage_photos set uploaded_at = now() - interval '3 hours' where shift_id = 'shift-request-004'`;
  assert.equal((await clockIn(ana, 'request-004')).status, 422, 'old photo');
  assert.equal((await sql`select 1 from field_shifts`).length, 0);
});

test('with a photo the clock in works; retries are safe; the photo is then locked', async () => {
  assert.equal((await upload(ana, 'request-010')).status, 200);
  assert.equal((await upload(ana, 'request-010', JPG2)).status, 200, 'retake before clock in');
  const first = await clockIn(ana, 'request-010');
  assert.equal(first.status, 200); assert.equal(first.body.open.id, 'shift-request-010');
  assert.equal((await clockIn(ana, 'request-010')).body.replayed, true);
  assert.equal((await upload(ana, 'request-010', JPG)).body.replayed, true);
  assert.deepEqual(files['truck-mileage'].get('shift-request-010'), JPG2, 'the photo used to clock in is not replaced');
});

test('crew job clock ins do not need a photo', async () => {
  assert.equal((await clockIn(laborer, 'request-020', 'job-1')).status, 200);
});

test('the board needs sign in, shows the photo on the shift, lists and searches', async () => {
  assert.equal((await board('photo=shift-request-010', {})).status, 401);
  assert.equal((await board('view=recent', {})).status, 401);
  const photo = await board('photo=shift-request-010');
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), JPG2);
  assert.equal((await board('photo=shift-nope')).status, 404);
  const { shifts } = (await result(await timeClock(new Request('https://board.test/api/time-clock', { headers: { 'x-a2z-session': session } })))).body;
  const route = shifts.find(s => s.id === 'shift-request-010'), crew = shifts.find(s => s.id === 'shift-request-020');
  assert.equal(route.mileagePhoto.archived, false); assert.ok(route.mileagePhoto.at);
  assert.equal('mileagePhoto' in crew, false);
  const found = await list('view=recent&q=dock');
  assert.deepEqual(found.photos.map(p => [p.id, p.driverName, p.clockedIn, p.clientName]), [['shift-request-010', 'Ana Driver', true, 'Harbor']]);
  assert.ok((await list('view=recent&q=ana')).photos.some(p => !p.clockedIn));
  assert.equal((await list('view=recent&q=%25')).photos.length, 0, 'search text is literal');
  assert.equal((await list('view=recent&day=2020-01-01')).photos.length, 0);
  assert.ok((await list('view=recent&day=' + pacificDay())).photos.length);
});

test('photos move to the archive store after 10 days, only when the copy is safe, and still open', async () => {
  await sql`update truck_mileage_photos set uploaded_at = now() - interval '11 days' where shift_id = 'shift-request-010'`;
  await sql`update truck_mileage_photos set uploaded_at = now() - interval '9 days' where shift_id = 'shift-request-002'`;
  archiveDown = true; await archive(); archiveDown = false;
  assert.ok(files['truck-mileage'].has('shift-request-010'), 'kept when the archive copy fails');
  assert.equal((await list('view=archived')).photos.length, 0);
  assert.equal((await archive()).status, 204);
  assert.deepEqual([...files['truck-mileage-archive'].keys()], ['shift-request-010']);
  assert.equal(files['truck-mileage'].has('shift-request-010'), false);
  assert.ok(files['truck-mileage'].has('shift-request-002'), '9 days old stays');
  assert.deepEqual((await list('view=archived')).photos.map(p => [p.id, p.archived]), [['shift-request-010', true]]);
  assert.ok(!(await list('view=recent')).photos.some(p => p.id === 'shift-request-010'));
  assert.deepEqual(Buffer.from(await (await board('photo=shift-request-010')).arrayBuffer()), JPG2);
  await archive(); // nothing left to do
  assert.equal(files['truck-mileage-archive'].size, 1);
});

test('the list pages without repeats', async () => {
  for (let i = 0; i < 50; i++) await sql`insert into truck_mileage_photos (shift_id, worker_key, worker_name, job_id, mime_type, size_bytes, archived_at) values (${'shift-page-' + i}, 'k', 'Pager', ${ROUTE}, 'image/jpeg', 1, now())`;
  const one = await list('view=archived&q=pager'), two = await list('view=archived&q=pager&offset=' + one.next);
  assert.equal(one.photos.length, 48); assert.equal(two.photos.length, 2); assert.equal(two.next, null);
  assert.equal(new Set([...one.photos, ...two.photos].map(p => p.id)).size, 50);
});
