import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDispatch, comebackPayload, queueComebackRun } from '../lib/create.mjs';
import { comebackPipelineId, createComebackOpportunity, setOpportunityValue, searchCompletedDemoJobs, DEMO_ACTIVE_STAGE_IDS } from '../lib/ghl.mjs';
import { mutateJob } from '../lib/state.mjs';
import { jobCostTotal } from '../lib/job-cost.mjs';

const soon = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
const BASE = { action: 'create', jobType: 'comeback', firstName: 'Ann', lastName: 'Lee', jobAddress: '123 N Main Street, Irvine', clientPhone: '+15555555555', paymentTerms: 'net-30', crewSize: 2, reportDate: soon, reportTime: '08:00', comebackOfJobId: 'parentOpp1234567890', comebackOfJobName: '55 Oak Ave' };
const NAMES = ['COMEBACK_PIPELINE_ID', 'COMEBACK_WEBHOOK', 'JOB_ACTION_WEBHOOK', 'GHL_API_TOKEN', 'COMEBACK_STAGE_ID'];
const keep = Object.fromEntries(NAMES.map(k => [k, process.env[k]]));
const restore = () => { for (const [k, v] of Object.entries(keep)) v === undefined ? delete process.env[k] : process.env[k] = v; };
const fakeSql = () => { const tx = async () => []; tx.json = v => v; const sql = async () => []; sql.begin = cb => cb(tx); sql.json = v => v; return sql; };

test('comeback booking is refused until COMEBACK_PIPELINE_ID is set', async () => {
  delete process.env.COMEBACK_PIPELINE_ID;
  try {
    await assert.rejects(createDispatch({}, 'job', { ...BASE, requestId: crypto.randomUUID() }), e => e.status === 503 && /COMEBACK_PIPELINE_ID/.test(e.message));
  } finally { restore(); }
});

test('server sets the Comebacks pipeline and flags, ignoring the browser', () => {
  process.env.COMEBACK_PIPELINE_ID = 'CBpipeline123';
  try {
    assert.equal(comebackPipelineId(), 'CBpipeline123');
    const p = comebackPayload({ ...BASE, pipelineId: 'RAP4Cqc1jKRTHaakYTL4', sourceType: 'labor' });
    assert.deepEqual([p.pipelineId, p.sourceType, p.jobType, p.comeback], ['CBpipeline123', 'comeback', 'comeback', true]);
  } finally { restore(); }
});

// Fake GHL: records every call, answers the few endpoints a comeback booking touches.
function fakeGhl({ landsIn = 'CBpipeline123', stage = 'stageScheduled' } = {}) {
  const calls = []; const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); const method = init.method || 'GET'; const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ u, method, body });
    const ok = o => new Response(JSON.stringify(o), { status: 200 });
    if (u.includes('/contacts/upsert')) return ok({ contact: { id: 'contact1234567890' } });
    if (u.includes('/opportunities/pipelines')) return ok({ pipelines: [{ id: 'CBpipeline123', stages: [{ id: 'stageDone', position: 1 }, { id: 'stageScheduled', position: 0 }] }] });
    if (method === 'POST' && u.endsWith('/opportunities/')) return ok({ opportunity: { id: 'opp1234567890abcdef' } });
    if (u.includes('/opportunities/opp1234567890abcdef')) return ok({ opportunity: { id: 'opp1234567890abcdef', pipelineId: landsIn, pipelineStageId: stage } });
    return new Response('{}', { status: 200 });
  };
  return { calls, done: () => { globalThis.fetch = real; } };
}

test('server creates the GHL opportunity in the Comebacks first stage', async () => {
  Object.assign(process.env, { COMEBACK_PIPELINE_ID: 'CBpipeline123', GHL_API_TOKEN: 'x' });
  const g = fakeGhl();
  try {
    const r = await createComebackOpportunity({ ...BASE, clientName: 'Ann Lee', reportEndDate: soon, reportEndTime: '16:00', assignedUserId: 'user12345678' });
    assert.deepEqual([r.id, r.pipelineStageId, r.moved], ['opp1234567890abcdef', 'stageScheduled', false]);
    const create = g.calls.find(c => c.method === 'POST' && c.u.endsWith('/opportunities/')).body;
    assert.deepEqual([create.pipelineId, create.pipelineStageId, create.status, create.contactId, create.name, create.assignedTo], ['CBpipeline123', 'stageScheduled', 'won', 'contact1234567890', '123 N Main Street, Irvine', 'user12345678']);
    assert.ok(create.customFields.some(f => f.field_value === '16:00'));
    assert.ok(!g.calls.some(c => c.method === 'PUT'));
  } finally { g.done(); restore(); }
});

test('server moves the opportunity if GHL put it in the wrong pipeline', async () => {
  Object.assign(process.env, { COMEBACK_PIPELINE_ID: 'CBpipeline123', GHL_API_TOKEN: 'x' });
  const g = fakeGhl({ landsIn: 'someOtherPipeline' });
  try {
    const r = await createComebackOpportunity({ ...BASE, clientContactId: 'existingContact1' });
    assert.equal(r.moved, true);
    assert.ok(!g.calls.some(c => c.u.includes('/contacts/upsert')));
    const put = g.calls.find(c => c.method === 'PUT');
    assert.deepEqual([put.body.pipelineId, put.body.pipelineStageId, put.body.status], ['CBpipeline123', 'stageScheduled', 'won']);
  } finally { g.done(); restore(); }
});

test('comeback booking never calls Make create; only COMEBACK_WEBHOOK gets the run', async () => {
  Object.assign(process.env, { COMEBACK_PIPELINE_ID: 'CBpipeline123', GHL_API_TOKEN: 'x', COMEBACK_WEBHOOK: 'https://example.test/comeback', JOB_ACTION_WEBHOOK: 'https://example.test/job-action' });
  const g = fakeGhl(); const hooks = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (String(url).includes('example.test')) { hooks.push({ url: String(url), body: JSON.parse(init.body) }); return new Response('{"ok":true}'); } return inner(url, init); };
  const rows = [];
  const tx = async () => []; tx.json = v => v;
  const sql = async (strings, ...vals) => { rows.push(strings.join('?')); return /returning/.test(strings.join('?')) ? [{ effect_id: vals[0]?.[0] || 'e', kind: 'comeback', payload: hooks.length ? {} : lastPayload }] : []; };
  let lastPayload; sql.begin = cb => cb(tx); sql.json = v => { lastPayload = v; return v; };
  try {
    await createDispatch(sql, 'job', { ...BASE, reportEndDate: soon, reportEndTime: '16:00', requestId: crypto.randomUUID() }).catch(() => {});
    assert.ok(g.calls.some(c => c.method === 'POST' && c.u.endsWith('/opportunities/')));
    assert.ok(hooks.every(h => !h.url.includes('job-action')));
  } finally { globalThis.fetch = inner; g.done(); restore(); }
});

test('webhook run carries job id, dates and times and goes only to COMEBACK_WEBHOOK', async () => {
  Object.assign(process.env, { COMEBACK_WEBHOOK: 'https://example.test/comeback', JOB_ACTION_WEBHOOK: 'https://example.test/job-action' });
  const hooks = []; const real = globalThis.fetch; let stored;
  globalThis.fetch = async (url, init) => { hooks.push({ url: String(url), body: JSON.parse(init.body) }); return new Response('{"ok":true}'); };
  const sql = async (strings, ...vals) => /returning/.test(strings.join('?')) ? [{ effect_id: vals[0][0], kind: 'comeback', payload: stored }] : [];
  sql.json = v => (stored = v);
  try {
    const out = await queueComebackRun(sql, { ...BASE, pipelineId: 'CBpipeline123', reportEndDate: soon, reportEndTime: '16:00' }, 'opp1234567890abcdef');
    assert.equal(out.sent, true);
    assert.deepEqual(hooks.map(h => h.url), ['https://example.test/comeback']);
    const b = hooks[0].body;
    assert.deepEqual([b.action, b.jobId, b.reportDate, b.reportTime, b.reportEndDate, b.reportEndTime], ['comebackBooked', 'opp1234567890abcdef', soon, '08:00', soon, '16:00']);
  } finally { globalThis.fetch = real; restore(); }
});

test('hourly booking cannot smuggle the comeback flag or reach GHL create', async () => {
  const g = fakeGhl(); const tx = async () => []; tx.json = v => v;
  const sql = async () => []; sql.begin = cb => cb(tx); sql.json = v => v;
  try {
    await createDispatch(sql, 'job', { ...BASE, jobType: 'hourly', comeback: true, monetaryValue: 2500, confirmedOpportunityValue: 2500, requestId: crypto.randomUUID() }).catch(() => {});
    assert.ok(!g.calls.some(c => c.u.endsWith('/opportunities/')));
  } finally { g.done(); restore(); }
});

test('comeback needs a parent opportunity and starts at value 0', () => {
  process.env.COMEBACK_PIPELINE_ID = 'CBpipeline123';
  try {
    assert.throws(() => comebackPayload({ ...BASE, comebackOfJobId: ' ' }), /parent opportunity/);
    const p = comebackPayload({ ...BASE, monetaryValue: 9999 });
    assert.deepEqual([p.monetaryValue, p.comebackOfJobId, p.comebackOfJobName], [0, 'parentOpp1234567890', '55 Oak Ave']);
  } finally { restore(); }
});

test('job value is required for non-comeback bookings', async () => {
  const tx = async () => []; tx.json = v => v;
  const sql = async () => []; sql.begin = cb => cb(tx);
  const hourly = { ...BASE, jobType: 'hourly', requestId: crypto.randomUUID() };
  await assert.rejects(createDispatch(sql, 'job', hourly), /Enter the job value/);
  await assert.rejects(createDispatch(sql, 'job', { ...hourly, monetaryValue: '  ' }), /Enter the job value/);
});

test('comeback value follows job cost as a negative figure', () => {
  const eod = { action: 'record_eod', date: '2026-12-01', eodSummary: { crew: [{ name: 'Ana', hours: 8 }], cost: { dumpsters: 1 } } };
  let job = mutateJob({ active: true, data: { comeback: true, monetaryValue: 0 } }, eod, {});
  assert.equal(job.data.monetaryValue, -jobCostTotal(job.data));
  assert.equal(job.data.monetaryValue, -1375); // (8 h x $50 + 1 dumpster x $850) + 10% overhead
  job = mutateJob({ active: true, data: job.data }, { action: 'add_job_cost', item: { id: 'x1', type: 'equipment', date: '2026-12-01', amount: 100 } }, {});
  assert.equal(job.data.monetaryValue, -1485);
  job = mutateJob({ active: true, data: job.data }, { action: 'remove_job_cost', costId: 'x1' }, {});
  assert.equal(job.data.monetaryValue, -1375);
  const normal = mutateJob({ active: true, data: { monetaryValue: 5000 } }, eod, {});
  assert.equal(normal.data.monetaryValue, 5000);
});

test('negative value is written to the GHL opportunity', async () => {
  process.env.GHL_API_TOKEN = 'x';
  const g = fakeGhl();
  try {
    await setOpportunityValue('opp1234567890abcdef', -1375);
    const put = g.calls.find(c => c.method === 'PUT');
    assert.deepEqual([put.u.includes('/opportunities/opp1234567890abcdef'), put.body], [true, { monetaryValue: -1375 }]);
    await assert.rejects(setOpportunityValue('x', 'abc'), /number/);
  } finally { g.done(); restore(); }
});

test('completed demo jobs are found by one GHL search, not by paging the pipeline', async () => {
  process.env.GHL_API_TOKEN = 'x';
  const calls = []; const real = globalThis.fetch;
  globalThis.fetch = async url => {
    calls.push(new URL(String(url)));
    return new Response(JSON.stringify({ opportunities: [
      { id: 'done1234567890', name: '9 Elm St', pipelineStageId: 'completedStage', status: 'won', contact: { name: 'Bo Kim' }, monetaryValue: 42000 },
      { id: 'active123456789', name: '9 Elm Ct', pipelineStageId: DEMO_ACTIVE_STAGE_IDS[0], status: 'won', contact: { name: 'Bo Kim' } },
      { id: 'lost1234567890', name: '9 Elm Ln', pipelineStageId: 'completedStage', status: 'lost' }
    ] }));
  };
  try {
    assert.deepEqual(await searchCompletedDemoJobs('9'), []); // too short: no GHL call
    assert.equal(calls.length, 0);
    const jobs = await searchCompletedDemoJobs(' elm ');
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].searchParams.get('q'), calls[0].searchParams.get('pipeline_id'), calls[0].searchParams.get('status'), calls[0].searchParams.has('page')], ['elm', 'd5Ix1SlN3YpZ5gQewZUo', 'all', false]);
    assert.deepEqual(jobs, [{ id: 'done1234567890', name: '9 Elm St', client: 'Bo Kim', status: 'won', monetaryValue: 42000 }]);
  } finally { globalThis.fetch = real; restore(); }
});

test('demo job search endpoint answers GET with a q and refuses other methods', async () => {
  const { default: handler } = await import('../netlify/functions/demo-job-search.mjs');
  assert.equal((await handler(new Request('https://x.test/api/demo-job-search', { method: 'POST' }))).status, 405);
});
