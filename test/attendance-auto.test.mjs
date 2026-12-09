import test from 'node:test';
import assert from 'node:assert/strict';
import { detectEvents } from '../lib/attendance-auto.mjs';
import { pacificToUtc } from '../lib/crew-text.mjs';
import { normalizeRules, DEFAULT_RULES } from '../lib/attendance.mjs';

const D = '2026-12-09';
const start = pacificToUtc(D, '07:00');
const min = n => new Date(start + n * 60000).toISOString();
const job = (crew, extra = {}) => ({ job_id: 'j1', data: { reportDate: D, reportTime: '07:00', jobAddress: '1 Main St', crew, ...extra } });
const ana = { id: 'c1', name: 'Ana Lopez', phone: '(206) 555-0101' };
const run = (jobs, shifts, nowMin, rules = DEFAULT_RULES, canTrack) => detectEvents({ jobs, shifts, days: [D], now: start + nowMin * 60000, rules, canTrack });
const shift = (at, o = {}) => ({ job_id: 'j1', worker_key: 'c1', worker_name: 'Ana Lopez', worker_phone: '+12065550101', clockInAt: at, ...o });

test('on time or inside the grace: nothing', () => {
  assert.deepEqual(run([job([ana])], [shift(min(-3))], 30), []);
  assert.deepEqual(run([job([ana])], [shift(min(5))], 30), []);
});
test('late past the grace = tardy, with the minutes in the detail', () => {
  const [e] = run([job([ana])], [shift(min(18))], 30);
  assert.equal(e.type, 'tardy'); assert.match(e.detail, /18 min/); assert.equal(e.autoKey, 'c1|j1|2026-12-09');
});
test('no clock in: waits for the no-show window, then no-show', () => {
  assert.deepEqual(run([job([ana])], [], 59), []);
  assert.equal(run([job([ana])], [], 60)[0].type, 'no_show');
});
test('rules move the lines', () => {
  const r = normalizeRules({ graceMinutes: 15, noShowAfterMinutes: 30 });
  assert.deepEqual(run([job([ana])], [shift(min(14))], 40, r), []);
  assert.equal(run([job([ana])], [], 30, r)[0].type, 'no_show');
});
test('matches the clock by phone or name when ids differ; custom start time is respected', () => {
  const w = { name: 'Ana Lopez', phone: '2065550101', workerTimes: { customTime: true, reportDate: D, reportTime: '09:00', reportEndTime: '17:00' } };
  assert.deepEqual(run([job([w])], [shift(min(125), { worker_key: 'other' })], 200), []); // 9:00 start, in at 9:05
});
test('skips cancelled jobs, other days, people without the clock, and jobs with no start time', () => {
  assert.deepEqual(run([job([ana], { status: 'cancelled' })], [], 600), []);
  assert.deepEqual(run([job([ana], { reportDate: '2026-12-01' })], [], 600), []);
  assert.deepEqual(run([job([ana])], [], 600, DEFAULT_RULES, () => false), []);
  assert.deepEqual(run([job([ana], { reportTime: '' })], [], 600), []);
});
test('only the first clock in of the day counts', () => {
  assert.deepEqual(run([job([ana])], [shift(min(2)), shift(min(90))], 200), []);
});
