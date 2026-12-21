import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { handleDriverWorksheet, sqlDependencies } from '../netlify/functions/driver-worksheet.mjs';

// The driver worksheet day record on a real PostgreSQL engine (PGlite).
const pg = new PGlite();
function adapter(engine) {
  const run = async (strings, ...values) => (await engine.query(strings.reduce((text, part, i) => text + (i ? '$' + i : '') + part, ''), values)).rows;
  run.json = value => JSON.stringify(value);
  run.begin = callback => engine.transaction(tx => callback(adapter(tx)));
  return run;
}
const sql = adapter(pg);
await ensureSchema(sql);

const identity = { driverKey: 'phone:2025550101', name: 'Test Driver', phone: '+12025550101' };
const URL = 'https://example.test/api/driver-worksheet';
const sent = [];
const deps = { identity: () => identity, authorize: async () => {}, today: () => '2026-12-09', deliver: async payload => { sent.push(payload); }, ...sqlDependencies(() => sql) };
const post = body => new Request(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = day => new Request(URL + '?day=' + day, { method: 'GET' });
const shift = (id, route, inAt, outAt, extra = {}) => sql`insert into field_shifts (id, worker_key, worker_name, job_id, clock_in, clock_out, signature, summary)
  values (${id}, ${identity.driverKey}, 'Test Driver', ${'driver-route:' + route}, ${sql.json({ at: inAt })}, ${outAt ? sql.json({ at: outAt }) : null}, ${outAt ? 'c2ln' : null}, ${extra.summary ? sql.json(extra.summary) : null})`;

test('saves the whole day, sends it, and stores edits as new versions', async () => {
  await shift('shift-dbtest-0001', 'route-a', '2026-12-08T14:00:00Z', null);
  const worksheetId = randomUUID(), rowId = randomUUID();
  const draft = [{ id: rowId, containerType: '30 yd', address: '1 Test St', tons: '2', dumpFee: '', paymentMethod: '', completed: false, receiptIds: [] }];

  let r = await handleDriverWorksheet(post({ action: 'save', worksheetId, day: '2026-12-08', rows: draft }), deps);
  assert.equal(r.status, 200, await r.clone().text());
  let view = await (await handleDriverWorksheet(get('2026-12-08'), deps)).json();
  assert.equal(view.worksheetId, worksheetId);
  assert.equal(view.rows[0].address, '1 Test St');
  assert.equal(view.open, true);

  // Sending is refused while a route is still open.
  assert.equal((await handleDriverWorksheet(post({ worksheetId, day: '2026-12-08', rows: draft }), deps)).status, 409);

  await sql`update field_shifts set clock_out = ${sql.json({ at: '2026-12-08T18:00:00Z' })}, signature = 'c2ln' where id = 'shift-dbtest-0001'`;
  await shift('shift-dbtest-0002', 'route-b', '2026-12-08T19:00:00Z', '2026-12-08T21:00:00Z');
  await shift('shift-dbtest-0003', 'route-c', '2026-12-09T19:00:00Z', '2026-12-09T21:00:00Z'); // next Pacific day
  r = await handleDriverWorksheet(post({ worksheetId, day: '2026-12-08', rows: draft }), deps);
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(sent.at(-1).workedMinutes, 240 + 120);
  assert.deepEqual(sent.at(-1).routeIds, ['route-a', 'route-b']);
  assert.equal(sent.at(-1).clockOutAt, '2026-12-08T21:00:00Z');

  r = await handleDriverWorksheet(post({ worksheetId, day: '2026-12-08', rows: [{ ...draft[0], tons: '4' }] }), deps);
  assert.equal((await r.json()).version, 2);
  view = await (await handleDriverWorksheet(get('2026-12-08'), deps)).json();
  assert.equal(view.sentVersion, 2);
  assert.equal(view.rows[0].tons, '4');
  assert.ok(view.sentAt);
  assert.equal(view.ready, true);

  // An autosave after sending keeps the send record.
  await handleDriverWorksheet(post({ action: 'save', worksheetId, day: '2026-12-08', rows: [{ ...draft[0], tons: '5' }] }), deps);
  view = await (await handleDriverWorksheet(get('2026-12-08'), deps)).json();
  assert.equal(view.sentVersion, 2);
  assert.equal(view.rows[0].tons, '5');
});
