// Every query this app sends to the shared A2Z core database (Supabase, role app_dispatch).
// Rules: a2z-storage docs/APP_CONTRACT.md. Each query function takes `sql` first.
// The board's own state stays in Netlify Database (netlify/functions/db.mjs); this is a
// second, separate client that is only created when USE_CORE_STORAGE=true.
import postgres from 'postgres';
import { deliverOpportunityEvent, drainOpportunityEvents } from './opportunity-outbox.mjs';
import { serialSql } from './serial-sql.mjs';
import { toBoardOpportunity, writeBackRow } from './core-map.mjs';

export const APP_SOURCE = 'dispatch';
// Upper bound of rows for one board read. More rows than this means something is wrong
// (or the board outgrew this read); refuse the read instead of showing a partial board.
export const BOARD_ROW_LIMIT = 2000;

export const coreEnabled = () => process.env.USE_CORE_STORAGE === 'true';
export const opportunityEventsEnabled = () => coreEnabled() && process.env.USE_CORE_OPPORTUNITY_EVENTS === 'true';

let client;
export function coreSql() {
  if (!client) {
    const url = process.env.CORE_DB_URL;
    if (!url) throw new Error('CORE_DB_URL is missing (USE_CORE_STORAGE is on)');
    // prepare: false is required by the Supabase transaction pooler (port 6543).
    // Queue application queries to avoid pipelining through Supabase.
    client = serialSql(postgres(url, { max: 1, prepare: false, max_pipeline: 1, idle_timeout: 20, connect_timeout: 10 }));
  }
  return client;
}

// core.sync_state is not granted to app_dispatch, so sync health cannot be read here.
// Instead: every configured pipeline must exist in core.pipelines (written by sync-ghl).
// A missing pipeline means core was never synced for it; an empty board would be wrong.
export async function assertPipelinesSynced(sql, pipelineIds) {
  const ids = [...new Set(pipelineIds.filter(Boolean))];
  if (!ids.length) throw new Error('no pipeline ids configured for the core read');
  const rows = await sql`
    select source_id from core.pipelines
    where source = 'ghl' and deleted_at is null
      and source_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))
    limit ${ids.length}`;
  const found = new Set(rows.map(r => r.source_id));
  const missing = ids.filter(id => !found.has(id));
  if (missing.length) throw new Error(`core has no synced pipeline ${missing.join(', ')}; refusing a partial board`);
}

// Won jobs in the given scopes, in the GHL search shape the board reads.
// scopes: [{ pipelineId, stageIds? }] (no stageIds = every stage of that pipeline).
// fieldIds: the job custom fields the board reads (only those leave the database).
// dateFieldIds: fields GHL sends as fieldValueDate.
export async function wonJobs(sql, { scopes, fieldIds, dateFieldIds = [], limit = BOARD_ROW_LIMIT }) {
  const scopeJson = JSON.stringify(scopes.map(s => ({ pipeline_id: s.pipelineId, stage_ids: s.stageIds?.length ? s.stageIds : null })));
  const rows = await sql`
    select j.source_id, j.name, j.status, j.pipeline_source_id, j.stage_source_id, j.monetary_value,
           j.contact_source_id, j.company_name,
           coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(j.custom_fields) e
                      where e.key in (select jsonb_array_elements_text(${JSON.stringify(fieldIds)}::text::jsonb))), '{}'::jsonb) as custom_fields,
           c.name as contact_name, c.first_name as contact_first_name, c.last_name as contact_last_name,
           c.phone as contact_phone, c.company_name as contact_company_name
    from core.jobs j
    left join core.contacts c on c.source = 'ghl' and c.source_id = j.contact_source_id and c.deleted_at is null
    where j.source = 'ghl' and j.status = 'won' and j.deleted_at is null
      and exists (select 1 from jsonb_to_recordset(${scopeJson}::text::jsonb) as s(pipeline_id text, stage_ids text[])
                   where j.pipeline_source_id = s.pipeline_id
                     and (s.stage_ids is null or j.stage_source_id = any (s.stage_ids)))
    order by j.source_updated_at desc nulls last, j.source_id
    limit ${limit + 1}`;
  if (rows.length > limit) throw new Error(`core returned more than ${limit} won jobs; refusing a partial board`);
  return rows.map(row => toBoardOpportunity(row, dateFieldIds));
}

export async function pipelineForWriteBack(sql, pipelineId) {
  if (!pipelineId) return null;
  const [row] = await sql`
    select name, stages from core.pipelines
    where source = 'ghl' and source_id = ${pipelineId} and deleted_at is null
    limit 1`;
  if (!row) return null;
  return { name: row.name, stages: typeof row.stages === 'string' ? JSON.parse(row.stages) : row.stages };
}

export async function upsertJobs(sql, rows) {
  const [{ result }] = await sql`select core.upsert_records('jobs', ${JSON.stringify(rows)}::text::jsonb) as result`;
  return result;
}

export async function deadLetter(sql, entity, sourceId, payload, error) {
  await sql`select core.dead_letter(${APP_SOURCE}, ${entity}, ${String(sourceId || '')}, ${JSON.stringify(payload ?? {})}::jsonb, ${String(error || 'unknown error').slice(0, 4000)})`;
}

// After a successful GHL PUT: copy the opportunity GHL returned into core.jobs.
// Never throws: the user's action already succeeded. On error it logs and dead-letters
// (the next scheduled sync-ghl run also repairs the row).
export async function mirrorOpportunity(sql, opportunity, fallbackId = '') {
  const id = opportunity?.id || fallbackId || '';
  try {
    if (!opportunity?.id) throw new Error('GHL returned no opportunity to write back');
    const pipeline = await pipelineForWriteBack(sql, opportunity.pipelineId);
    const result = await upsertJobs(sql, [writeBackRow(opportunity, pipeline)]);
    return { ok: true, result };
  } catch (error) {
    console.error('core write-back failed', { table: 'jobs', sourceId: id, error: error.message });
    try { await deadLetter(sql, 'jobs', id, opportunity ?? {}, error.message); }
    catch (deadError) { console.error('core dead-letter failed', { table: 'jobs', sourceId: id, error: deadError.message }); }
    return { ok: false, error: error.message };
  }
}

// The durable Core record is retried by the existing reconcile job if apply fails.
async function writeOpportunityEvent(opportunity, operation, sql = coreSql()) {
  const pipeline = await pipelineForWriteBack(sql, opportunity.pipelineId);
  const row = writeBackRow(opportunity, pipeline);
  const [{ result }] = await sql`select core.write_opportunity_event(${operation}, ${JSON.stringify(row)}::jsonb) as result`;
  return result;
}

export async function mirrorOpportunityEvent(opportunity, operation, expectedId = '', getSql = coreSql) {
  if (!opportunityEventsEnabled() || !opportunity?.id || (expectedId && opportunity.id !== expectedId)) return;
  return deliverOpportunityEvent(opportunity, operation, (o, action) => writeOpportunityEvent(o, action, getSql()));
}

export async function retryOpportunityOutbox() {
  if (opportunityEventsEnabled()) await drainOpportunityEvents(writeOpportunityEvent);
}

// A confirmed GHL change with its operation, for either write-back mode. Never throws.
export async function mirrorConfirmed(opportunity, operation, id) {
  if (opportunityEventsEnabled()) return mirrorOpportunityEvent(opportunity, operation, id);
  return mirrorIfEnabled(opportunity, id);
}

// Write-back entry point for lib/ghl.mjs. Does nothing when the flag is off.
export async function mirrorIfEnabled(opportunity, fallbackId = '', getSql = coreSql) {
  if (!coreEnabled()) return null;
  if (opportunityEventsEnabled()) return mirrorOpportunityEvent(opportunity, 'updated', fallbackId, getSql);
  let sql;
  try { sql = getSql(); }
  catch (error) {
    console.error('core write-back skipped', { table: 'jobs', sourceId: opportunity?.id || fallbackId, error: error.message });
    return { ok: false, error: error.message };
  }
  return mirrorOpportunity(sql, opportunity, fallbackId);
}
