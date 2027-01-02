// The Logistics row saves a move's date and time by itself, and only when both are filled in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const slice = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
const code = slice('// Typed but not yet saved date/time', 'function renderLogisticsAttention')
  + slice('// Move date and time save themselves', 'function redrawLogisticsKeepingFocus');

function board() {
  const saves = [];
  const context = vm.createContext({
    CONFIG: {}, saves,
    commitState: async (url, body) => saves.push(body),
    logisticsMoveByKey: () => ({}), logisticsIdentity: () => ({}),
    redrawLogisticsKeepingFocus: () => {}, showToast: () => {}
  });
  vm.runInContext(code, context);
  return { saves, context };
}
function row(date, time, saved = { date: '', time: '' }) {
  const hint = { textContent: '' };
  const parts = { '.logistics-date-input': { value: date }, '.logistics-time-input': { value: time }, '.logi-when-hint': hint };
  return { hint, dataset: { moveId: 'm1', id: 'job1', ...saved }, querySelector: s => parts[s] };
}

test('half filled date and time is not saved and says what is missing', async () => {
  for (const [date, time, want] of [['2027-01-05', '', /Add time/], ['', '07:00', /Add date/], ['0002-01-05', '07:00', /Add date/]]) {
    const { saves, context } = board(), wrap = row(date, time);
    await context.saveLogisticsSchedule(wrap);
    assert.equal(saves.length, 0, `${date} ${time}`);
    assert.match(wrap.hint.textContent, want);
  }
});

test('clearing a saved time keeps the saved schedule', async () => {
  const { saves, context } = board();
  await context.saveLogisticsSchedule(row('2027-01-05', '', { date: '2027-01-05', time: '07:00' }));
  assert.equal(saves.length, 0);
});

test('a complete date and time saves once, and an unchanged one does not', async () => {
  const { saves, context } = board();
  await context.saveLogisticsSchedule(row('2027-01-05', '07:00'));
  await context.saveLogisticsSchedule(row('2027-01-05', '07:00', { date: '2027-01-05', time: '07:00' }));
  assert.equal(saves.length, 1);
  assert.equal(saves[0].action, 'update_schedule');
  assert.equal(saves[0].scheduledDate, '2027-01-05');
  assert.equal(saves[0].scheduledTime, '07:00');
});

test('a move with a date but no time yet asks for the time', async () => {
  const { saves, context } = board(), wrap = row('2027-01-05', '', { date: '2027-01-05', time: '' });
  await context.saveLogisticsSchedule(wrap);
  assert.equal(saves.length, 0);
  assert.match(wrap.hint.textContent, /Add time/);
});
