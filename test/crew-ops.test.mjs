import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCrewRoster, crewRoster, checkCrewChange, crewPreviewToken, logCrewChange } from '../lib/crew-ops.mjs';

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
