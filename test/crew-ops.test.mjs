import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCrewRoster, crewRoster, checkCrewChange, crewPreviewToken, logCrewChange, crewTextRecipients, defaultCrewTiming, queueCrewEffects, prepareOrReplay, crewRecipientIds } from '../lib/crew-ops.mjs';

const raw = { labor: [
  { id: 'w1', name: 'Alex Sample', phone: '555-010-1000', tags: ['lead'] },
  { id: 'w2', name: 'Bea Sample', phone: '555-010-2000' },
  { id: 'w3', name: 'Cal Sample' },
  { id: 'w4', name: 'Hidden Sample', phone: '555-010-4000' }
] };
const roster = mergeCrewRoster(raw, [{ contactId: 'w5', name: 'Dee Sample', phone: '555-010-5000', labor: true }, { contactId: 'w6', name: 'Driver', driver: true }],
  [{ contactId: 'w4', name: 'Hidden Sample', role: 'labor' }]);
const jobs = [
  { jobId: 'job1', version: 3, active: true, crewSize: 2, reportDate: '2027-01-04', reportTime: '07:00', reportEndDate: '2027-01-04', reportEndTime: '15:00', crew: [{ id: 'w1', name: 'Alex Sample' }] },
  { jobId: 'job2', jobAddress: 'Sample site', active: true, reportDate: '2027-01-04', reportTime: '12:00', reportEndDate: '2027-01-04', reportEndTime: '16:00', crew: [{ id: 'w2', name: 'Bea Sample' }] }
];
const view = (extra = {}) => crewRoster({ jobId: 'job1', date: '2027-01-04', jobs, roster, asOf: '2027-01-01T00:00:00Z', stale: false, ...extra });
test('board roster merges manual and hidden workers without phones', () => {
  const v = view();
  assert.deepEqual(v.workers.map(w => w.id), ['w1', 'w2', 'w3', 'w5']);
  assert.deepEqual(v.workers.map(w => w.status), ['assigned_here', 'booked', 'free', 'free']);
  assert.deepEqual(v.workers[0].tags, ['lead']);
  assert.equal(v.workers[2].hasPhone, false);
  assert.equal(v.workers[1].conflicts[0].jobId, 'job2');
  assert.doesNotMatch(JSON.stringify(v), /555-010/);
  assert.equal(view({ date: '2027-01-05' }).workers[1].status, 'free');
  assert.equal(view({ stale: true }).workers[2].status, 'unknown');
});
test('crew checks require explicit conflict and overage confirmation and reject stale versions', () => {
  const args = { jobId: 'job1', action: 'add', version: 3, workerIds: ['w2', 'w3'], text: { mode: 'default' } };
  const checked = checkCrewChange(args, jobs[0], roster, view());
  assert.deepEqual(checked.warnings.map(w => w.code), ['double_booked', 'over_crew_size', 'no_phone']);
  assert.equal(checked.allowed, false);
  assert.equal(checkCrewChange({ ...args, confirmConflict: true, confirmOverage: true }, jobs[0], roster, view()).allowed, true);
  assert.throws(() => checkCrewChange({ ...args, version: 2 }, jobs[0], roster, view()), /changed/);
  assert.throws(() => checkCrewChange({ ...args, action: 'remove' }, jobs[0], roster, view()), /not assigned/);
  assert.equal(checkCrewChange({ ...args, action: 'remove', workerIds: ['w1'] }, jobs[0], roster, view()).allowed, true);
});
test('unknown schedules and custom worker hours do not produce false conflicts', () => {
  const other = { ...jobs[1], crew: [{ id: 'w2', name: 'Bea Sample', workerTimes: { customTime: true, reportDate: '2027-01-04', reportTime: '16:00', reportEndDate: '2027-01-04', reportEndTime: '17:00' } }] };
  assert.equal(view({ jobs: [jobs[0], other] }).workers[1].status, 'free');
  assert.equal(view({ jobs: [{ ...jobs[0], reportTime: '' }, jobs[1]] }).workers[1].status, 'unknown');
});

test('preview changes when a private phone changes without exposing it', () => {
  const args = { workerIds: ['w1'] };
  const data = { view: view(), selected: [roster[0]] };
  const token = crewPreviewToken(args, data, [], 'test-secret');
  const changed = { ...data, selected: [{ ...roster[0], phone: '555-010-9999' }] };
  assert.notEqual(token, crewPreviewToken(args, changed, [], 'test-secret'));
  assert.doesNotMatch(token, /555/);
});
test('activity inserts use the transaction and propagate failure', async () => {
  const inserts = [];
  const tx = (strings, ...values) => { inserts.push({ sql: strings.join('?'), values }); return Promise.resolve([]); };
  tx.json = x => x;
  await logCrewChange(tx, { uid: 'u1', name: 'Sample' }, 'Assigned', jobs[0], [roster[0]], Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(inserts.length, 1);
  assert.match(inserts[0].sql, /insert into dispatch_activity/);
  const failing = () => Promise.reject(new Error('insert failed'));
  failing.json = x => x;
  await assert.rejects(logCrewChange(failing, {}, 'Assigned', jobs[0], [roster[0]]), /insert failed/);
});
test('hidden assigned workers stay private and still count toward crew size', () => {
  const jobsHidden = [{ ...jobs[0], crew: [...jobs[0].crew, { id: 'w4', name: 'Hidden Sample' }] }, jobs[1]];
  const v = view({ jobs: jobsHidden });
  assert.deepEqual(v.assigned, ['w1']);
  assert.equal(v.assignedCount, 2);
  assert.doesNotMatch(JSON.stringify(v), /w4|Hidden Sample/);
  assert.ok(checkCrewChange({ action: 'add', version: 3, workerIds: ['w5'], text: { mode: 'default' } }, jobsHidden[0], roster, v).warnings.some(w => w.code === 'over_crew_size'));
});

test('preview recipients match additions and notified removals', () => {
  assert.deepEqual(crewTextRecipients({ action: 'add', text: { mode: 'default' } }, [roster[0], roster[1]], view()), ['Bea Sample']);
  assert.deepEqual(crewTextRecipients({ action: 'remove', text: { mode: 'default' } }, [roster[0], roster[1]], view(), [roster[0]]), ['Alex Sample']);
  assert.deepEqual(crewTextRecipients({ action: 'remove', text: { mode: 'none' } }, [roster[0]], view(), [roster[0]]), []);
});

test('elapsed default timing remains stable across previews', () => {
  const first = defaultCrewTiming(jobs[0], Date.parse('2027-01-05T00:00:00Z'));
  const second = defaultCrewTiming(jobs[0], Date.parse('2027-01-06T00:00:00Z'));
  assert.equal(first, 'The board texts now.');
  assert.equal(second, first);
  assert.notEqual(defaultCrewTiming(jobs[0], Date.parse('2027-01-01T00:00:00Z')), first);
});

test('notification queue inserts use the save transaction and propagate errors', async () => {
  const inserts = [];
  const tx = (strings, ...values) => { inserts.push(strings.join('?')); return Promise.resolve([]); };
  tx.json = x => x;
  const effect = { action: 'assign', workers: [roster[0]], text: { mode: 'default' } };
  await queueCrewEffects(tx, 'request-sample', 'job1', jobs[0], effect);
  assert.match(inserts[0], /insert into dispatch_effects/);
  const fail = () => Promise.reject(new Error('queue failed'));
  fail.json = x => x;
  await assert.rejects(queueCrewEffects(fail, 'request-sample', 'job1', jobs[0], effect), /queue failed/);
});

test('custom worker hours follow the rescheduled job date', () => {
  const other = { ...jobs[1], reportDate: '2027-01-05', reportEndDate: '2027-01-05',
    crew: [{ id: 'w2', name: 'Bea Sample', workerTimes: { customTime: true, reportDate: '2027-01-04', reportTime: '12:00', reportEndDate: '2027-01-04', reportEndTime: '16:00' } }] };
  assert.equal(view({ jobs: [jobs[0], other] }).workers[1].status, 'free');
  assert.equal(view({ jobs: [jobs[0], other], date: '2027-01-05' }).workers[1].status, 'booked');
});

test('concurrent confirmation replays a commit that made preflight stale', async () => {
  let stored = null;
  let writes = 0;
  const read = async () => stored;
  const first = await prepareOrReplay(read, async () => ({ version: 3 }));
  const second = await prepareOrReplay(read, async () => {
    assert.ok(first.data);
    writes++;
    stored = { record: { version: 4 } };
    throw Object.assign(new Error('changed'), { status: 409 });
  });
  assert.equal(second.result.replayed, true);
  assert.equal(second.result.record.version, 4);
  assert.equal(writes, 1);
  await assert.rejects(prepareOrReplay(async () => null, async () => {
    throw Object.assign(new Error('changed'), { status: 409 });
  }), /changed/);
});
test('preview token binds the notified recipient set', () => {
  const args = { workerIds: ['w1'] };
  const data = { view: view(), selected: [roster[0]], recipientIds: ['w1'] };
  assert.notEqual(crewPreviewToken(args, data, [], 'test-secret'),
    crewPreviewToken(args, { ...data, recipientIds: [] }, [], 'test-secret'));
});
test('removal recipient IDs distinguish equal names and reject a changed notification snapshot', () => {
  const a = { ...roster[0], name: 'Same Name' };
  const b = { ...roster[1], name: 'Same Name' };
  const args = { action: 'remove', workerIds: [a.key, b.key], text: { mode: 'default' } };
  const ids = crewRecipientIds(args, [a, b], view(), [{ id: a.id, name: a.name }]);
  assert.deepEqual(ids, [a.key]);
  const data = { view: view(), selected: [a, b], recipientIds: ids };
  assert.notEqual(crewPreviewToken(args, data, [], 'test-secret'),
    crewPreviewToken(args, { ...data, recipientIds: [a.key, b.key] }, [], 'test-secret'));
});
