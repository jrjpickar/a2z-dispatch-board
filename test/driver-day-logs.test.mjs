import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { handleDriverWorksheet, sqlDependencies } from '../netlify/functions/driver-worksheet.mjs';
import { handleDriverDayLogs, seesMoney } from '../netlify/functions/driver-day-logs.mjs';
import { buildSlackPost, buildSlackTrip, driverLogSlack, postDriverLog, saveReceipt } from '../lib/driver-day-logs.mjs';
import { StateError } from '../lib/state.mjs';
import { createFakeSlack } from '../sandbox/fake-slack.mjs';

// Driver logs kept on the server and posted to a made-up Slack, on a real PostgreSQL engine (PGlite).
const pg = new PGlite();
function adapter(engine) {
  const run = async (strings, ...values) => (await engine.query(strings.reduce((text, part, i) => text + (i ? '$' + i : '') + part, ''), values)).rows;
  run.json = value => JSON.stringify(value);
  run.begin = callback => engine.transaction(tx => callback(adapter(tx)));
  return run;
}
const sql = adapter(pg);
await ensureSchema(sql);

const files = new Map();
const store = { set: async (key, blob) => { files.set(key, await blob.arrayBuffer()); }, get: async key => files.get(key) || null };
const fake = createFakeSlack();
const env = { SLACK_DRIVER_LOG_CHANNEL: 'C0TEST0001', SLACK_BOT_TOKEN_2: 'test-token' };
const slack = driverLogSlack(env, fake.fetch);
const identity = { driverKey: 'phone:2025550101', name: 'Test *Driver* <!channel>', phone: '+12025550101' };
const day = '2026-12-08', worksheetId = randomUUID(), tripA = randomUUID(), tripB = randomUUID();
let runs = [];
const deps = { identity: () => identity, authorize: async () => {}, today: () => day, deliver: async () => {}, ...sqlDependencies(() => sql),
  storeReceipt: receipt => saveReceipt(sql, store, receipt), afterSend: (who, d) => runs.push(postDriverLog({ sql, store, slack, workerKey: who.driverKey, day: d, sleep: async () => {} })) };
const api = 'https://example.test/api/driver-worksheet';
const post = body => handleDriverWorksheet(new Request(api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), deps);
const upload = (rowId, bytes) => handleDriverWorksheet(new Request(api + '?' + new URLSearchParams({ action: 'receipt', worksheetId, rowId, day }), { method: 'POST', body: bytes }), deps);
const jpeg = Buffer.from([255, 216, 255, 1, 2, 3]);
const row = (id, extra = {}) => ({ id, action: 'swap', address: '1 Test St', customer: 'Test Client', containerType: '30 yd', tons: '2.5', dumpFee: '80', paymentMethod: 'card', receiptIds: [], ...extra });
const send = async rows => { runs = []; const r = await post({ worksheetId, day, rows }); assert.equal(r.status, 200, await r.clone().text()); return (await Promise.all(runs))[0]; };
const guards = { sql, store: async () => store, slack, session: async () => ({ uid: 'u' }), money: async () => true, write: async () => {} };
const board = (query = '', extra = {}, init) => handleDriverDayLogs(new Request('https://example.test/api/driver-day-logs' + query, init), { ...guards, ...extra });
const list = async (query, extra) => (await (await board(query, extra)).json()).logs;
const retry = extra => board('', extra, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ worksheetId, day }) });
let receiptId;

test('a receipt is stored on the server before Make, and survives Make being down', async () => {
  await sql`insert into field_shifts (id, worker_key, job_id, clock_in, clock_out, signature) values ('shift-logs-0001', ${identity.driverKey}, 'driver-route:r1',
    ${sql.json({ at: '2026-12-08T15:00:00Z' })}, ${sql.json({ at: '2026-12-08T23:30:00Z' })}, 'c2ln')`;
  const down = await handleDriverWorksheet(new Request(api + '?' + new URLSearchParams({ action: 'receipt', worksheetId, rowId: tripA, day }), { method: 'POST', body: jpeg }),
    { ...deps, deliver: async () => { throw new StateError('Make down', 502); } });
  assert.equal(down.status, 502);
  assert.equal(files.size, 1);
  receiptId = (await (await upload(tripA, jpeg)).json()).eventId; // the retry is the same file
  assert.equal(files.size, 1);
  assert.equal((await sql`select id from driver_receipts`).length, 1);
});

test('a draft shows as not sent and is never posted', async () => {
  await post({ action: 'save', worksheetId, day, rows: [row(tripA)] });
  const [log] = await list();
  assert.deepEqual([log.sentAt, log.slack, log.workedMinutes], [null, null, null]);
  assert.equal((await retry()).status, 409);
  assert.equal(fake.calls.length, 0);
});

test('sending makes one post with a threaded reply per trip and the receipt in the thread', async () => {
  assert.deepEqual(await send([row(tripA, { receiptIds: [receiptId] }), row(tripB, { action: 'drop_off', tons: '', dumpFee: '', paymentMethod: '', unscheduled: true })]), { state: 'posted' });
  const [thread, ...others] = fake.view();
  assert.equal(others.length, 0);
  assert.match(thread.text, /^:truck: \*Test Driver &lt;!channel&gt;\* \| Tue, Dec 8, 2026\n7:00 AM to 3:30 PM \(8h 30m\)\n2 trips \| 2\.5 tons \| \$80\.00 dump fees \| 1 receipt$/);
  assert.deepEqual(thread.replies.map(r => r.files ? 'file' : r.text.split('\n')[0]), ['*1. Swap, 30 yd*', 'file', '*2. Drop off, 30 yd* (unscheduled)']);
  assert.match(thread.replies[2].text, /No receipt$/);
  assert.deepEqual(fake.file(thread.replies[1].files[0].id).bytes, jpeg);
  const [log] = await list();
  assert.equal(log.slack.state, 'posted'); assert.match(log.slack.link, /^https:\/\/sandbox\.slack\.com\//);
  assert.deepEqual([log.workedMinutes, log.tons, log.dumpFees, log.trips[1].tons], [510, 2.5, 80, null]);
});

test('sending again posts nothing new; an edit changes the same messages', async () => {
  const before = fake.messages.length;
  assert.equal((await send([row(tripA, { receiptIds: [receiptId] }), row(tripB, { action: 'drop_off', tons: '', dumpFee: '', paymentMethod: '', unscheduled: true })])).state, 'skipped');
  assert.equal((await send([row(tripA, { tons: '4', receiptIds: [receiptId] })])).state, 'posted');
  const [thread] = fake.view();
  assert.equal(fake.messages.length, before);
  assert.match(thread.text, /4 tons[\s\S]*version 2/);
  assert.equal(thread.replies.at(-1).text, 'Trip removed by the driver');
});

test('a draft saved after sending does not change the sent log', async () => {
  await post({ action: 'save', worksheetId, day, rows: [row(tripA, { tons: '9' })] });
  assert.equal((await list())[0].tons, 4);
});

test('Slack failing keeps the log, says why, and Retry finishes without doubles', async () => {
  const before = fake.messages.length;
  fake.fail = { 'files.getUploadURLExternal': 'missing_scope' };
  const second = (await (await upload(tripB, Buffer.from('%PDF-1.4'))).json()).eventId;
  const result = await send([row(tripA, { tons: '4', receiptIds: [receiptId] }), row(tripB, { receiptIds: [second] })]);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /files:write/);
  assert.equal((await list())[0].slack.state, 'failed');
  fake.fail = { 'chat.update': 'not_in_channel', 'files.getUploadURLExternal': 'not_in_channel' };
  const refused = await retry(); assert.equal(refused.status, 502); assert.match((await refused.json()).error, /Invite it/);
  fake.fail = {};
  assert.equal((await retry()).status, 200);
  assert.equal((await list())[0].slack.state, 'posted');
  assert.equal(fake.messages.length, before + 1, 'only the new receipt was added; the removed trip came back in place');
});

test('two runs at once post once; a deleted post is started again', async () => {
  fake.reset();
  await sql`update driver_worksheet_days set slack_hash = null`;
  const states = (await Promise.all([1, 2].map(() => postDriverLog({ sql, store, slack, workerKey: identity.driverKey, day })))).map(r => r.state).sort();
  assert.deepEqual(states, ['posted', 'skipped']);
  await send([row(tripA, { tons: '6', receiptIds: [receiptId] })]);
  assert.equal(fake.view().length, 1);
  assert.match(fake.view()[0].text, /6 tons/);
});

test('waits when Slack says slow down', async () => {
  let limited = true; const waits = [];
  const slow = driverLogSlack(env, async (url, init) => limited && url.endsWith('chat.update') ? (limited = false, new Response('', { status: 429, headers: { 'retry-after': '3' } })) : fake.fetch(url, init));
  await sql`update driver_worksheet_days set slack_hash = null, sent_count = sent_count + 1`;
  assert.equal((await postDriverLog({ sql, store, slack: slow, workerKey: identity.driverKey, day, sleep: async ms => { waits.push(ms); } })).state, 'posted');
  assert.deepEqual(waits, [3000]);
});

test('dispatchers get fees and receipts, viewers do not; writes and files are guarded', async () => {
  const no = async () => { throw new StateError('no', 403); };
  await sql`insert into dispatch_user_roles (user_id, name, role) values ('view-1', 'Viewer', 'viewer'), ('block-1', 'Blocked', 'blocked')`;
  const as = uid => ({ session: async () => ({ uid, name: uid }), money: who => seesMoney(sql, who) });
  assert.equal((await list('', as('dispatcher-1')))[0].dumpFees, 80);
  assert.equal((await board('?receipt=' + receiptId, as('dispatcher-1'))).status, 200);
  assert.equal((await board('?receipt=' + receiptId, as('block-1'))).status, 403);
  const [log] = await list('', as('view-1'));
  assert.doesNotMatch(JSON.stringify(log), /dumpFee|paymentMethod|checkNumber|driver-receipt|phone:|2025550101/);
  assert.equal(log.receipts, 1);
  assert.equal((await board('?receipt=' + receiptId, as('view-1'))).status, 403);
  assert.equal((await board('?receipt=' + receiptId, { session: no })).status, 403);
  assert.equal((await board('', { session: no })).status, 403);
  assert.equal((await retry({ write: no })).status, 403);
  const file = await board('?receipt=' + receiptId);
  assert.equal(file.headers.get('content-type'), 'image/jpeg'); assert.deepEqual(Buffer.from(await file.arrayBuffer()), jpeg);
  assert.equal((await board('?receipt=nope')).status, 404);
});

test('search, day and sent filters', async () => {
  assert.equal((await list('?q=test%20st')).length, 1);
  assert.equal((await list('?q=nowhere')).length, 0);
  assert.equal((await list('?day=2026-12-07')).length, 0);
  assert.equal((await list('?show=unsent')).length, 0);
  assert.equal((await board('?day=bad')).status, 400);
});

test('off until a channel ID and a token are set', async () => {
  assert.match(driverLogSlack({}).reason, /CHANNEL is not set/);
  assert.match(driverLogSlack({ ...env, SLACK_DRIVER_LOG_CHANNEL: '#driver-logs' }).reason, /channel ID/);
  // The other bot and the user token are never borrowed.
  assert.match(driverLogSlack({ SLACK_DRIVER_LOG_CHANNEL: 'C0TEST0001', SLACK_BOT_TOKEN: 'other-bot', SLACK_USER_TOKEN: 'person' }).reason, /SLACK_BOT_TOKEN_2 is not set/);
  assert.equal((await retry({ slack: driverLogSlack({}) })).status, 503);
});

test('unknown numbers stay unknown', () => {
  const log = { clockInAt: null, clockOutAt: null, workedMinutes: null, rows: [{ action: '', address: '', receiptIds: ['a'] }] };
  assert.match(buildSlackPost({ driverName: 'A', day, version: 1, log }), /No clock in this day\n1 trip \| 1 receipt$/);
  assert.equal(buildSlackTrip(log.rows[0], 1, 1), '*1. Stop*\nNo address\n1 receipt (1 file not on our server)');
});
