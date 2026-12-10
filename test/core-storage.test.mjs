// USE_CORE_STORAGE=true: board reads come from core (fake sql), GHL writes stay, and the
// GHL PUT result is written back to core without failing the user's action.
// The flag-off path is covered by the existing tests (they run with the flag unset).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
function adapter(e) { const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows; sql.json = JSON.stringify; sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql; }
const realDb = await import('../netlify/functions/db.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => adapter(pg), ensureSchema: realDb.ensureSchema } });

// Fake core client: records every query and answers by pattern.
let core;
function fakeCore(handlers) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ');
    calls.push({ text, values });
    for (const [re, fn] of handlers) if (re.test(text)) return fn(values, text);
    throw new Error('unexpected core query: ' + text);
  };
  sql.calls = calls;
  return sql;
}
const realCore = await import('../lib/core-store.mjs');
mock.module('../lib/core-store.mjs', { namedExports: {
  ...realCore,
  coreSql: () => core,
  mirrorIfEnabled: (o, id) => realCore.mirrorIfEnabled(o, id, () => core)
} });

const { default: dashboard } = await import('../netlify/functions/dashboard-data.mjs');
const { default: logistics } = await import('../netlify/functions/logistics-data.mjs');
const { syncJobSchedule, moveToChangeOrderPipeline } = await import('../lib/ghl.mjs');
const { mapOpportunity, writeBackRow, toBoardOpportunity, DEFAULT_PIPELINE_KINDS } = await import('../lib/core-map.mjs');

const sql = adapter(pg);
await realDb.ensureSchema(sql);

const LABOR = 'RAP4Cqc1jKRTHaakYTL4', DEMO = 'd5Ix1SlN3YpZ5gQewZUo', CO = 'Nvk3EKhRzg5omo4BLCOK', CONTAINER = 'F8i8hB7E5xHrJbJUXFr4';
const LABOR_STAGE = 'b3ba7011-5b50-48b1-986d-fed4281289f6', DEMO_STAGE = 'bb901617-1ec6-4f3c-8c77-27ccafb96404';
const END_DATE = 'gPo421cmQiTMJP2EpkD4', REPORT_DATE = 'rY3IebKlcBhAjWlaSSQm';
const ghlCalls = [];
const emptyGhl = () => { globalThis.fetch = async u => { ghlCalls.push(String(u)); return new Response(JSON.stringify({ opportunities: [], meta: {} }), { status: 200, headers: { 'content-type': 'application/json' } }); }; };
const noGhl = () => { globalThis.fetch = async u => { ghlCalls.push(String(u)); throw new Error('GHL must not be called'); }; };
const jobRow = (id, pipeline, stage, extra = {}) => ({
  source_id: id, name: `${id} Main St`, status: 'won', pipeline_source_id: pipeline, stage_source_id: stage, monetary_value: '1500.00',
  contact_source_id: `c-${id}`, company_name: 'Job Co', custom_fields: { [REPORT_DATE]: '2026-12-03', [END_DATE]: 1764806400000 },
  contact_name: 'Ana Ruiz', contact_first_name: 'Ana', contact_last_name: 'Ruiz', contact_phone: '+17145550100', contact_company_name: 'Ruiz LLC', ...extra
});
const pipelinesOk = ids => [/from core\.pipelines/, values => JSON.parse(values[0]).filter(id => ids.includes(id)).map(source_id => ({ source_id }))];

test.beforeEach(() => {
  process.env.USE_CORE_STORAGE = 'true';
  process.env.GHL_API_TOKEN = 'test-token';
  ghlCalls.length = 0;
  noGhl();
});
test.after(() => { delete process.env.USE_CORE_STORAGE; });

test('core-map: mapOpportunity keeps the a2z-storage row keys and rules', () => {
  const row = mapOpportunity({ id: 'o1', name: ' 1 Main ', pipelineId: LABOR, pipelineStageId: 's1', status: 'WON', monetaryValue: '$1,200', contactId: 'c1',
    contact: { companyName: 'Co' }, assignedTo: 'u1', customFields: [{ id: 'f1', fieldValueString: 'x' }, { id: 'f2', fieldValueDate: 1764806400000 }], createdAt: '2026-11-01T00:00:00Z' },
  { s1: 'Won' }, DEFAULT_PIPELINE_KINDS, {});
  assert.deepEqual(Object.keys(row).sort(), ['address', 'assigned_to_source_id', 'company_name', 'contact_source_id', 'custom_fields', 'kind', 'last_stage_change_at',
    'last_status_change_at', 'monetary_value', 'name', 'parent_job_source_id', 'pipeline_source_id', 'source', 'source_created_at', 'source_id', 'source_updated_at', 'stage_name', 'stage_source_id', 'status'].sort());
  assert.equal(row.source, 'ghl'); assert.equal(row.kind, 'labor'); assert.equal(row.status, 'won'); assert.equal(row.monetary_value, 1200);
  assert.equal(row.name, '1 Main'); assert.equal(row.stage_name, 'Won');
  assert.deepEqual(row.custom_fields, { f1: 'x', f2: 1764806400000 });
});

test('core-map: board shape from a core row (contact, custom field types, number value)', () => {
  const o = toBoardOpportunity({ ...jobRow('j1', LABOR, LABOR_STAGE), custom_fields: { [REPORT_DATE]: '2026-12-03', [END_DATE]: '1764806400000', arr: ['a', 'b'], n: 4 } }, [END_DATE]);
  assert.equal(o.id, 'j1'); assert.equal(o.monetaryValue, 1500); assert.equal(o.pipelineId, LABOR); assert.equal(o.pipelineStageId, LABOR_STAGE);
  assert.deepEqual(o.contact, { id: 'c-j1', name: 'Ana Ruiz', companyName: 'Ruiz LLC', email: undefined, phone: '+17145550100', tags: undefined });
  assert.deepEqual(o.customFields, [
    { id: REPORT_DATE, fieldValueString: '2026-12-03' }, { id: END_DATE, fieldValueDate: 1764806400000 },
    { id: 'arr', fieldValueArray: ['a', 'b'] }, { id: 'n', fieldValueNumber: 4 }]);
  const noContact = toBoardOpportunity({ ...jobRow('j2', LABOR, LABOR_STAGE), contact_source_id: null, monetary_value: null });
  assert.equal(noContact.contact, undefined); assert.equal(noContact.monetaryValue, undefined);
  const companyFallback = toBoardOpportunity({ ...jobRow('j3', LABOR, LABOR_STAGE), contact_company_name: null, contact_name: null });
  assert.equal(companyFallback.contact.companyName, 'Job Co'); assert.equal(companyFallback.contact.name, 'Ana Ruiz');
});

test('core-map: write-back row drops fields the PUT response leaves out', () => {
  const row = writeBackRow({ id: 'o1', pipelineId: LABOR, pipelineStageId: LABOR_STAGE, status: 'won', customFields: [{ id: 'f1', fieldValueString: 'x' }] },
    { name: 'Labor', stages: [{ id: LABOR_STAGE, name: 'Scheduled' }] });
  assert.deepEqual(row, { source: 'ghl', source_id: 'o1', kind: 'labor', pipeline_source_id: LABOR, stage_source_id: LABOR_STAGE, stage_name: 'Scheduled', status: 'won', custom_fields: { f1: 'x' } });
  const noFields = writeBackRow({ id: 'o2', name: 'x' }, null);
  assert.deepEqual(noFields, { source: 'ghl', source_id: 'o2', name: 'x' }, 'no customFields array: custom_fields is not sent (never a partial jsonb)');
});

test('core-store: won jobs query filters in SQL, bounds rows, refuses a partial board', async () => {
  core = fakeCore([[/from core\.jobs/, () => [jobRow('j1', LABOR, LABOR_STAGE)]]]);
  const jobs = await realCore.wonJobs(core, { scopes: [{ pipelineId: LABOR, stageIds: [LABOR_STAGE] }, { pipelineId: CO }], fieldIds: [REPORT_DATE], limit: 5 });
  assert.equal(jobs.length, 1);
  const { text, values } = core.calls[0];
  for (const part of ["j.source = 'ghl'", "j.status = 'won'", 'j.deleted_at is null', 'c.deleted_at is null', 'jsonb_to_recordset', 'limit ?']) assert.ok(text.includes(part), part);
  assert.ok(!/select \*|j\.\*|c\.\*/.test(text), 'no select *');
  assert.deepEqual(JSON.parse(values[1]), [{ pipeline_id: LABOR, stage_ids: [LABOR_STAGE] }, { pipeline_id: CO, stage_ids: null }]);
  assert.deepEqual(JSON.parse(values[0]), [REPORT_DATE]);
  assert.equal(values.at(-1), 6, 'asks for limit + 1 to detect overflow');

  core = fakeCore([[/from core\.jobs/, () => Array.from({ length: 3 }, (_, i) => jobRow('j' + i, LABOR, LABOR_STAGE))]]);
  await assert.rejects(realCore.wonJobs(core, { scopes: [{ pipelineId: LABOR }], fieldIds: [], limit: 2 }), /refusing a partial board/);

  core = fakeCore([pipelinesOk([LABOR])]);
  await assert.rejects(realCore.assertPipelinesSynced(core, [LABOR, DEMO]), new RegExp(`no synced pipeline ${DEMO}`));
  await realCore.assertPipelinesSynced(core, [LABOR]);
});

test('dashboard-data (flag on): same job shape from core, no GHL search', async () => {
  await sql`delete from dispatch_feed_cache`;
  core = fakeCore([
    pipelinesOk([LABOR, DEMO, CO]),
    [/from core\.jobs/, () => [jobRow('co1', CO, 'co-stage'), jobRow('d1', DEMO, DEMO_STAGE), jobRow('l1', LABOR, LABOR_STAGE)]]
  ]);
  const res = await dashboard(new Request('http://x/api/dashboard-data'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(ghlCalls.length, 0, 'no GHL call');
  assert.deepEqual(body.jobs.map(j => [j.id, j.sourceType]), [['l1', 'labor'], ['d1', 'demo'], ['co1', 'change_order']]);
  assert.deepEqual(body.jobs[0], {
    id: 'l1', name: 'l1 Main St', status: 'won',
    contact: { id: 'c-l1', name: 'Ana Ruiz', companyName: 'Ruiz LLC', phone: '+17145550100' },
    customFields: [{ id: REPORT_DATE, fieldValueString: '2026-12-03' }, { id: END_DATE, fieldValueDate: 1764806400000 }],
    monetaryValue: 1500, pipelineStageId: LABOR_STAGE, pipelineId: LABOR, sourceType: 'labor'
  });
  const scopes = JSON.parse(core.calls[1].values[1]);
  assert.deepEqual(scopes.map(s => s.pipeline_id), [LABOR, DEMO, CO]);
  assert.equal(scopes[0].stage_ids.length, 2); assert.equal(scopes[2].stage_ids, null);
  assert.equal(JSON.parse(core.calls[1].values[0]).length, 4, 'only the four report date/time fields leave core');
  const [cache] = await sql`select data from dispatch_feed_cache where key = 'ghl-jobs'`;
  assert.equal((typeof cache.data === 'string' ? JSON.parse(cache.data) : cache.data).length, 3, 'feed cache keeps the same shape for crew text / field clock');
});

test('dashboard-data (flag on): core error or never-synced pipeline falls back to GHL, never an empty board', async () => {
  emptyGhl();
  await sql`delete from dispatch_feed_cache`;
  core = fakeCore([pipelinesOk([LABOR, DEMO])]); // change order pipeline never synced
  ghlCalls.length = 0;
  let res = await dashboard(new Request('http://x/api/dashboard-data'));
  assert.equal(res.status, 200);
  assert.ok(ghlCalls.length > 0, 'GHL searched instead');
  await sql`delete from dispatch_feed_cache`;
  core = fakeCore([[/./, () => { throw new Error('connection refused'); }]]);
  ghlCalls.length = 0;
  res = await dashboard(new Request('http://x/api/dashboard-data'));
  assert.equal(res.status, 200);
  assert.ok(ghlCalls.length > 0, 'GHL searched instead');
});

test('dashboard-data (flag on): Refresh / own saves (?fresh=1) always read live GHL, core untouched', async () => {
  emptyGhl();
  await sql`delete from dispatch_feed_cache`;
  core = fakeCore([pipelinesOk([LABOR, DEMO, CO]), [/from core\.jobs/, () => [jobRow('l1', LABOR, LABOR_STAGE)]]]);
  ghlCalls.length = 0;
  const res = await dashboard(new Request('http://x/api/dashboard-data?fresh=1'));
  assert.equal(res.status, 200);
  assert.ok(ghlCalls.length > 0);
  assert.equal(core.calls.length, 0, 'no core query on a fresh read');
});

test('logistics-data (flag on): container moves from core, merged with board state', async () => {
  await sql`insert into logistics_move_state (move_id, data) values ('k1', ${JSON.stringify({ moveId: 'k1', driverName: 'Dee' })})`;
  core = fakeCore([pipelinesOk([CONTAINER]), [/from core\.jobs/, () => [jobRow('k1', CONTAINER, 'k-stage'), jobRow('k2', CONTAINER, 'k-stage', { contact_source_id: null })]]]);
  const res = await logistics(new Request('http://x/api/logistics-data'));
  assert.equal(res.status, 200);
  const { moves } = await res.json();
  assert.equal(ghlCalls.length, 0);
  const k1 = moves.find(m => m.moveId === 'k1'), k2 = moves.find(m => m.moveId === 'k2');
  assert.equal(k1.clientName, 'Ana Ruiz'); assert.equal(k1.clientPhone, '+17145550100'); assert.equal(k1.companyName, 'Ruiz LLC');
  assert.equal(k1.monetaryValue, 1500); assert.equal(k1.pipelineId, CONTAINER); assert.equal(k1.driverName, 'Dee');
  assert.equal(k2.clientName, ''); assert.equal(k2.clientPhone, '');
  assert.deepEqual(JSON.parse(core.calls[1].values[1]), [{ pipeline_id: CONTAINER, stage_ids: null }]);

  core = fakeCore([[/./, () => { throw new Error('timeout'); }]]);
  emptyGhl(); ghlCalls.length = 0;
  assert.equal((await logistics(new Request('http://x/api/logistics-data'))).status, 200, 'core error falls back to GHL');
  assert.ok(ghlCalls.length > 0);
});

async function pendingJob(id) {
  await sql`insert into job_shared_state (job_id, data, active) values (${id}, ${JSON.stringify({ jobId: id, reportDate: '2026-12-03', reportTime: '07:00' })}, true) on conflict (job_id) do nothing`;
  await sql`insert into dispatch_crm_sync (job_id, pending) values (${id}, true) on conflict (job_id) do update set pending = true`;
}
const ghlPut = opportunity => {
  globalThis.fetch = async (u, init) => { ghlCalls.push(`${init?.method || 'GET'} ${new URL(String(u)).pathname}`); return Response.json({ opportunity }); };
};

test('save_times write-back (flag on): GHL PUT unchanged, full opportunity upserted into core', async () => {
  await pendingJob('w1');
  const returned = { id: 'w1', name: '1 Main', pipelineId: LABOR, pipelineStageId: LABOR_STAGE, status: 'won', monetaryValue: 900,
    contactId: 'c1', assignedTo: 'u1', customFields: [{ id: REPORT_DATE, fieldValueString: '2026-12-03' }, { id: 'other', fieldValueString: 'kept' }], updatedAt: '2026-12-02T10:00:00Z' };
  ghlPut(returned);
  core = fakeCore([
    [/from core\.pipelines/, () => [{ name: 'Labor', stages: [{ id: LABOR_STAGE, name: 'Scheduled' }] }]],
    [/core\.upsert_records/, () => [{ result: { received: 1, inserted: 0, updated: 1, unchanged: 0 } }]]
  ]);
  const result = await syncJobSchedule(sql, 'w1');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(ghlCalls, ['PUT /opportunities/w1']);
  const upsert = core.calls.find(c => c.text.includes('upsert_records'));
  assert.ok(upsert.text.includes("core.upsert_records('jobs'"));
  const [row] = JSON.parse(upsert.values[0]);
  assert.equal(row.source, 'ghl'); assert.equal(row.source_id, 'w1'); assert.equal(row.stage_name, 'Scheduled'); assert.equal(row.kind, 'labor');
  assert.deepEqual(row.custom_fields, { [REPORT_DATE]: '2026-12-03', other: 'kept' }, 'whole custom field map, not only the PUT fields');
  assert.ok(!('company_name' in row), 'PUT response has no contact object: company_name is not overwritten');
  assert.equal((await sql`select pending from dispatch_crm_sync where job_id = 'w1'`)[0].pending, false);
});

test('save_times write-back (flag on): core error never fails the save and is dead-lettered', async () => {
  await pendingJob('w2');
  ghlPut({ id: 'w2', pipelineId: LABOR, customFields: [] });
  core = fakeCore([
    [/from core\.pipelines/, () => []],
    [/core\.upsert_records/, () => { throw new Error('permission denied for table jobs'); }],
    [/core\.dead_letter/, () => []]
  ]);
  const errors = mock.method(console, 'error', () => {});
  const result = await syncJobSchedule(sql, 'w2');
  errors.mock.restore();
  assert.deepEqual(result, { ok: true });
  const dead = core.calls.find(c => c.text.includes('dead_letter'));
  assert.deepEqual(dead.values.slice(0, 3), ['dispatch', 'jobs', 'w2']);
  assert.equal(dead.values[4], 'permission denied for table jobs');

  // Dead-letter failing too still does not fail the save.
  await pendingJob('w3');
  ghlPut({ id: 'w3', pipelineId: LABOR, customFields: [] });
  core = fakeCore([[/./, () => { throw new Error('core down'); }]]);
  const quiet = mock.method(console, 'error', () => {});
  assert.deepEqual(await syncJobSchedule(sql, 'w3'), { ok: true });
  quiet.mock.restore();
});

test('save_times: GHL failure writes nothing to core; flag off sends no core query', async () => {
  await pendingJob('w4');
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'bad' }), { status: 422 });
  core = fakeCore([]);
  assert.equal((await syncJobSchedule(sql, 'w4')).ok, false);
  assert.equal(core.calls.length, 0);

  process.env.USE_CORE_STORAGE = 'false';
  await pendingJob('w5');
  ghlPut({ id: 'w5', customFields: [] });
  core = fakeCore([]);
  assert.deepEqual(await syncJobSchedule(sql, 'w5'), { ok: true });
  assert.equal(core.calls.length, 0, 'flag off: no core write');
});

test('change order move (flag on): pipeline move is written back to core', async () => {
  process.env.CHANGE_ORDER_STAGE_ID = 'co-stage';
  globalThis.fetch = async (u, init) => {
    ghlCalls.push(`${init?.method || 'GET'} ${new URL(String(u)).pathname}`);
    return Response.json({ opportunity: init?.method === 'PUT'
      ? { id: 'm1', pipelineId: CO, pipelineStageId: 'co-stage', status: 'won', customFields: [] }
      : { id: 'm1', pipelineId: LABOR, pipelineStageId: LABOR_STAGE } });
  };
  core = fakeCore([[/from core\.pipelines/, () => []], [/core\.upsert_records/, () => [{ result: {} }]]]);
  const moved = await moveToChangeOrderPipeline('m1');
  delete process.env.CHANGE_ORDER_STAGE_ID;
  assert.equal(moved.status, 'moved');
  assert.deepEqual(ghlCalls, ['GET /opportunities/m1', 'PUT /opportunities/m1']);
  const [row] = JSON.parse(core.calls.find(c => c.text.includes('upsert_records')).values[0]);
  assert.equal(row.pipeline_source_id, CO); assert.equal(row.kind, 'change_order'); assert.equal(row.stage_source_id, 'co-stage');
  assert.ok(!('stage_name' in row), 'stage name unknown in core: not overwritten');
});
