import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sheetCost, dayCost, JOB_COST_RATES } from '../lib/job-cost.mjs';
import { mutateJob } from '../lib/state.mjs';

test('sheet cost: hours x $50, $850 a dumpster, 10% overhead', () => {
  const c = sheetCost({ dumpsters: 2, equipment: [{ description: 'Jack hammer', amount: 85 }, { description: '', amount: 0 }], materials: [{ description: 'Visqueen', amount: 45.5 }] },
    [{ hours: 8 }, { hours: 6.5 }, { hours: 0 }]);
  assert.equal(c.manDays, 2); assert.equal(c.hours, 14.5); assert.equal(c.labor, 725); assert.equal(c.dumpsterCost, 1700);
  assert.equal(c.equipment.length, 1); assert.equal(c.subtotal, 2555.5); assert.equal(c.overhead, 255.55); assert.equal(c.total, 2811.05);
});
test('bad input never counts', () => {
  const c = sheetCost({ dumpsters: -3, equipment: [{ amount: 'abc' }, { amount: -10 }] }, [{ hours: 'x' }]);
  assert.equal(c.total, 0); assert.equal(c.equipment.length, 0);
});
test('record_eod keeps a server recalculated day total, summing sheets on the same date', () => {
  const crew = [{ name: 'Ana', hours: 8 }];
  let job = { active: true, data: { crew: [{ name: 'Ana' }] } };
  const send = cost => { job = { ...mutateJob(job, { action: 'record_eod', date: '2026-11-20', eodSummary: { crew, cost } }) }; };
  send({ dumpsters: 1, total: 999999 });
  send({ dumpsters: 0, materials: [{ description: 'Tape', amount: 10 }] });
  const day = job.data.jobCostDays['2026-11-20'];
  assert.equal(day.sheets, 2); assert.equal(day.labor, 800); assert.equal(day.dumpsterCost, 850);
  assert.equal(day.total, 1826);
  assert.equal(dayCost([{}]), null);
});
test('added costs work on open and closed jobs and can be removed', () => {
  let job = { active: false, data: {} };
  job = mutateJob(job, { action: 'add_job_cost', costAddedBy: 'Jesse', item: { id: 'a', date: '2026-11-21', type: 'equipment', description: 'Skid steer', amount: 1200 } });
  assert.equal(job.data.jobCostExtras[0].total, 1320);
  job = mutateJob({ active: false, data: job.data }, { action: 'add_job_cost', item: { id: 'a', date: '2026-11-21', type: 'equipment', amount: 1200 } });
  assert.equal(job.data.jobCostExtras.length, 1);
  assert.throws(() => mutateJob({ active: true, data: {} }, { action: 'add_job_cost', item: { date: '2026-11-21', type: 'fuel', amount: 5 } }), /equipment rental or material/);
  assert.throws(() => mutateJob({ active: true, data: {} }, { action: 'add_job_cost', item: { date: '2026-11-21', type: 'materials', amount: 0 } }), /amount/);
  job = mutateJob({ active: false, data: job.data }, { action: 'remove_job_cost', costId: 'a' });
  assert.equal(job.data.jobCostExtras.length, 0);
});
test('board preview uses the same rates as the server', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const m = html.match(/const JOB_COST_RATES = \{ laborRate: (\d+), dumpsterRate: (\d+), overheadPct: (\d+) \}/);
  assert.deepEqual(m.slice(1).map(Number), [JOB_COST_RATES.laborRate, JOB_COST_RATES.dumpsterRate, JOB_COST_RATES.overheadPct]);
  assert.equal(html, readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'));
});
import { normalizeRates, validateRates } from '../lib/job-cost.mjs';
import { buildJobCostSheet } from '../lib/job-cost-sheet.mjs';
test('Admin rates: saved rates drive new sheets, bad saved values fall back', () => {
  assert.deepEqual(normalizeRates({ laborRate: '55', dumpsterRate: -1, overheadPct: 12.5 }), { laborRate: 55, dumpsterRate: 850, overheadPct: 12.5 });
  assert.throws(() => validateRates({ laborRate: '', dumpsterRate: 900, overheadPct: 10 }), /Labor rate/);
  const job = mutateJob({ active: true, data: {} }, { action: 'record_eod', date: '2026-12-01', eodSummary: { crew: [{ name: 'Ana', hours: 8 }], cost: { dumpsters: 1 } } }, { jobCostRates: { laborRate: 60, dumpsterRate: 900, overheadPct: 0 } });
  assert.equal(job.data.jobCostDays['2026-12-01'].total, 480 + 900);
  assert.deepEqual(job.data.jobCostDays['2026-12-01'].crew, [{ name: 'Ana', hours: 8 }]);
});
test('Google sheet layout: weekly labor, other costs, totals that match the board', () => {
  let job = { active: true, data: {} };
  job = mutateJob(job, { action: 'record_eod', date: '2026-11-30', eodSummary: { crew: [{ name: 'Ana', hours: 8 }, { name: 'Luis', hours: 6 }], cost: { dumpsters: 2, equipment: [{ description: 'Saw', amount: 85, receiptId: 'rc-' + 'c'.repeat(32) }] } } });
  job = mutateJob(job, { action: 'add_job_cost', item: { id: 'a', date: '2026-12-02', type: 'materials', description: 'Tape', amount: 10 } });
  const b = buildJobCostSheet(job.data, { jobName: '1 Main St', clientName: 'Brady', value: 10000, changeOrders: [{ name: 'Extra wall', value: 500 }], rates: { laborRate: 50, dumpsterRate: 850, overheadPct: 10 }, receiptUrl: id => 'https://b.test/r?id=' + id });
  const flat = b.rows.map(r => r.join('|')).join('\n');
  assert.match(flat, /WEEK 1 \| MON 11\/30/); assert.match(flat, /ANA\|=IFERROR\(VLOOKUP/); assert.match(flat, /HYPERLINK\("https:\/\/b\.test\/r\?id=rc-c+","Receipt"\)/);
  assert.match(flat, /Change order #1: Extra wall\|\|500/); assert.match(flat, /Tape \(added\)/);
  assert.deepEqual(b.payRateNames, ['ANA', 'LUIS']);
  assert.doesNotMatch(flat, /[–—]/);
  assert.ok(b.rows.every(r => r.length === b.cols));
});
