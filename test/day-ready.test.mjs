// Day ready meters: a job is ready with a saved time and a full crew; missing data is never shown as zero.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const from = html.indexOf('function isJobReady');
const code = html.slice(from, html.indexOf('function renderDayReady', from));

const context = vm.createContext({
  isClosedOnBoard: j => !!j.closed, getReportDate: j => j.date, getSharedState: () => null,
  hasSavedJobTimes: j => !!j.time, hasFullLaborCrew: j => j.crew >= j.crewSize
});
vm.runInContext(code, context);

test('counts only open jobs on that day and names missing crew sizes', () => {
  const jobs = [
    { date: 'd1', time: '07:00', crew: 2, crewSize: 2 },
    { date: 'd1', time: '07:00', crew: 1, crewSize: 2 },
    { date: 'd1', time: '', crew: 2, crewSize: 2 },
    { date: 'd1', time: '07:00', crew: 1 },
    { date: 'd1', time: '07:00', crew: 2, crewSize: 2, closed: true },
    { date: 'd2', time: '07:00', crew: 2, crewSize: 2 }
  ];
  assert.deepEqual({ ...context.dayReadySummary(jobs, 'd1') }, { total: 4, ready: 1, noSize: 1 });
});
