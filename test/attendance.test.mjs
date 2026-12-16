import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, normalizeRules, activeWindow, isOtherStrikes, DEFAULT_RULES } from '../lib/attendance.mjs';
import { readFileSync } from 'node:fs';

const ev = (type, date, id) => ({ id: id ?? `${type}${date}`, type, date });
const T = '2026-12-09';

test('tardies: first tardy none, second = 1 strike, each one after = 1 more', () => {
  const s = n => summarize(Array.from({ length: n }, (_, i) => ev('tardy', `2026-12-0${i + 1}`)), DEFAULT_RULES, T).strikes;
  assert.deepEqual([0, 1, 2, 3, 4].map(s), [0, 0, 1, 2, 3]);
});
test('call off = 1, no-show = 2, and they add up to the limit', () => {
  const r = summarize([ev('call_off', '2026-12-01'), ev('no_show', '2026-12-02')], DEFAULT_RULES, T);
  assert.equal(r.strikes, 3); assert.equal(r.status, 'limit');
  assert.deepEqual(r.counts, { tardy: 0, call_off: 1, no_show: 1 });
});
test('status: clear, warning one under the limit, limit', () => {
  assert.equal(summarize([], DEFAULT_RULES, T).status, 'ok');
  assert.equal(summarize([ev('no_show', '2026-12-01')], DEFAULT_RULES, T).status, 'warning');
});
test('rolling 90 days: day 90 still counts, day 91 is history', () => {
  const r = summarize([ev('no_show', '2026-09-11'), ev('no_show', '2026-09-10')], DEFAULT_RULES, T);
  assert.equal(r.strikes, 2); // 09-11 is 89 days back (counts), 09-10 is 90 days back (counts)
  const old = summarize([ev('no_show', '2026-09-09')], DEFAULT_RULES, T);
  assert.equal(old.strikes, 0); assert.equal(old.historyCount, 1);
  assert.equal(old.events[0].counts, false); // still listed as history
});
test('tardies older than the window do not pair with new ones', () => {
  const r = summarize([ev('tardy', '2026-06-01'), ev('tardy', '2026-12-01')], DEFAULT_RULES, T);
  assert.equal(r.strikes, 0);
});
test('rolling resetsOn is when the oldest counting event expires', () => {
  assert.equal(summarize([ev('call_off', '2026-12-01')], DEFAULT_RULES, T).resetsOn, '2027-03-01');
});
test('Other uses its selected whole number of strikes independently of the rules', () => {
  for (const otherStrikes of [0, 1, 2, 3]) {
    const events = [{ ...ev('other', '2026-12-01'), otherStrikes }];
    const summary = summarize(events, { ...DEFAULT_RULES, callOff: 8, noShow: 9 }, T);
    assert.equal(summary.strikes, otherStrikes);
    assert.equal(summary.events[0].strikes, otherStrikes);
    assert.equal(summary.events[0].counts, true);
    assert.equal(isOtherStrikes(otherStrikes), true);
  }
  for (const invalid of [-1, 4, 1.5, '2', null, undefined]) {
    assert.equal(isOtherStrikes(invalid), false);
  }
});
test('Other expires normally and a zero-strike event does not move the rolling reset date', () => {
  const events = [
    { ...ev('other', '2026-09-09'), otherStrikes: 3 },
    { ...ev('other', '2026-11-30'), otherStrikes: 0 },
    { ...ev('other', '2026-12-01'), otherStrikes: 2 },
    ev('call_off', '2026-12-02'),
  ];
  const summary = summarize(events, DEFAULT_RULES, T);
  assert.equal(summary.strikes, 3);
  assert.equal(summary.historyCount, 1);
  assert.equal(summary.resetsOn, '2027-03-01');
});
test('cycle mode: fixed 90 day periods from the start date', () => {
  const rules = normalizeRules({ mode: 'cycle', cycleStart: '2026-10-01' });
  assert.deepEqual(activeWindow(rules, T), { start: '2026-10-01', end: '2026-12-29', resetsOn: '2026-12-30' });
  const r = summarize([ev('no_show', '2026-09-30'), ev('call_off', '2026-10-01')], rules, T);
  assert.equal(r.strikes, 1);
  assert.equal(summarize([ev('call_off', '2026-12-29')], rules, '2026-12-30').strikes, 0); // new period
});
test('tuning the rules changes the count (sandbox)', () => {
  const events = [ev('tardy', '2026-12-01'), ev('tardy', '2026-12-02'), ev('no_show', '2026-12-03')];
  assert.equal(summarize(events, DEFAULT_RULES, T).strikes, 3);
  assert.equal(summarize(events, { ...DEFAULT_RULES, noShow: 3 }, T).strikes, 4);
  assert.equal(summarize(events, { ...DEFAULT_RULES, tardiesForFirstStrike: 3 }, T).strikes, 2);
});
test('normalizeRules clamps junk and fills defaults', () => {
  assert.deepEqual(normalizeRules(null), DEFAULT_RULES);
  const r = normalizeRules({ limit: 999, windowDays: 'x', mode: 'bad', cycleStart: 'nope', callOff: -4 });
  assert.equal(r.limit, 20); assert.equal(r.windowDays, 90); assert.equal(r.mode, 'rolling'); assert.equal(r.cycleStart, ''); assert.equal(r.callOff, 0);
});
test('attendance panel is registered, senior only by default', () => {
  assert.match(readFileSync(new URL('../lib/layout.mjs', import.meta.url), 'utf8'), /id: 'attendance'[^}]*audience: 'senior'/);
});
