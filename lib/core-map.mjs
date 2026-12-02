// Mapping between GHL opportunities and core.jobs rows (no I/O).
// mapOpportunity is a port of a2z-storage supabase/functions/_shared/ghl.ts (mapOpportunity);
// keep the two in step. toBoardOpportunity goes the other way: it rebuilds the GHL search
// shape the board already reads, so the UI does not change when USE_CORE_STORAGE is on.

// ---------- helpers (port of a2z-storage _shared/runtime.ts) ----------
export const iso = v => {
  if (v === null || v === undefined || v === '') return null;
  let n;
  if (typeof v === 'number' || /^\d{10,13}$/.test(String(v))) {
    n = Number(v);
    if (n < 1e12) n *= 1000; // seconds -> ms
  } else n = Date.parse(String(v));
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
};
export const num = v => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
export const text = (v, max = 1000) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};
export const nameKey = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ---------- pipeline kinds (same defaults as a2z-storage) ----------
export const DEFAULT_PIPELINE_KINDS = {
  d5Ix1SlN3YpZ5gQewZUo: 'demo',
  RAP4Cqc1jKRTHaakYTL4: 'labor',
  F8i8hB7E5xHrJbJUXFr4: 'container',
  Nvk3EKhRzg5omo4BLCOK: 'change_order',
  VMYXilFR93XJEgprCi7j: 'hiring',
};
const KINDS = new Set(['demo', 'labor', 'container', 'change_order', 'hiring', 'gc_bid', 'other']);
export function pipelineKinds(extra = process.env.GHL_PIPELINE_KINDS) {
  if (!extra) return DEFAULT_PIPELINE_KINDS;
  const parsed = JSON.parse(extra); // throws on bad JSON, same as a2z-storage
  return { ...DEFAULT_PIPELINE_KINDS, ...Object.fromEntries(Object.entries(parsed).filter(([, v]) => KINDS.has(String(v)))) };
}
export function kindFor(pipelineId, name, kinds) {
  if (kinds[pipelineId]) return kinds[pipelineId];
  const n = nameKey(name);
  if (/change order/.test(n)) return 'change_order';
  if (/multiple gc|gc bid|bidding/.test(n)) return 'gc_bid';
  if (/container/.test(n)) return 'container';
  if (/hiring|recruit/.test(n)) return 'hiring';
  if (/labor/.test(n)) return 'labor';
  if (/demo/.test(n)) return 'demo';
  return 'other';
}

const fieldValue = f => f.fieldValueString ?? f.fieldValueNumber ?? f.fieldValueArray ?? f.fieldValueDate ?? f.fieldValue ?? f.value ?? null;
export const customFieldMap = list => Object.fromEntries((list ?? []).filter(f => f?.id).map(f => [f.id, fieldValue(f)]));
const STATUSES = new Set(['open', 'won', 'lost', 'abandoned', 'deleted']);

// Canonical GHL opportunity -> core.jobs row (same keys and rules as a2z-storage).
export function mapOpportunity(o, stageNames, kinds, pipelineNames) {
  if (!o?.id) throw new Error('opportunity has no id');
  const status = String(o.status ?? '').toLowerCase();
  const cf = customFieldMap(o.customFields);
  return {
    source: 'ghl', source_id: o.id, name: text(o.name, 500),
    kind: kindFor(o.pipelineId ?? '', pipelineNames[o.pipelineId ?? ''] ?? '', kinds),
    pipeline_source_id: o.pipelineId ?? null, stage_source_id: o.pipelineStageId ?? null,
    stage_name: o.pipelineStageId ? stageNames[o.pipelineStageId] ?? null : null,
    status: STATUSES.has(status) ? status : null, monetary_value: num(o.monetaryValue),
    contact_source_id: o.contactId ?? o.contact?.id ?? null, company_name: text(o.contact?.companyName, 300),
    assigned_to_source_id: o.assignedTo || null, parent_job_source_id: null, address: null,
    custom_fields: cf,
    source_created_at: iso(o.createdAt), source_updated_at: iso(o.updatedAt),
    last_status_change_at: iso(o.lastStatusChangeAt), last_stage_change_at: iso(o.lastStageChangeAt),
  };
}

// Row for a write-back after a GHL PUT. The PUT response can leave out fields that the
// search response has (for example `contact`). core.upsert_records writes only the keys
// it gets, so keys whose GHL field is absent are dropped instead of being written as null.
// parent_job_source_id and address are never set by GHL and are dropped too.
export function writeBackRow(o, pipeline) {
  const stageNames = Object.fromEntries((pipeline?.stages ?? []).map(s => [s.id, s.name]));
  const pipelineNames = pipeline ? { [o.pipelineId]: pipeline.name } : {};
  const kinds = pipelineKinds();
  const row = mapOpportunity(o, stageNames, kinds, pipelineNames);
  const absent = k => !Object.hasOwn(o, k) || o[k] === undefined;
  const drop = ['parent_job_source_id', 'address'];
  if (absent('name')) drop.push('name');
  if (absent('pipelineId')) drop.push('pipeline_source_id', 'kind');
  else if (!pipeline && !kinds[o.pipelineId]) drop.push('kind'); // unknown pipeline: keep the synced kind
  if (absent('pipelineStageId')) drop.push('stage_source_id', 'stage_name');
  else if (!stageNames[o.pipelineStageId]) drop.push('stage_name');
  if (absent('status')) drop.push('status');
  if (absent('monetaryValue')) drop.push('monetary_value');
  if (absent('contactId') && !o.contact?.id) drop.push('contact_source_id');
  if (!o.contact || o.contact.companyName === undefined) drop.push('company_name');
  if (absent('assignedTo')) drop.push('assigned_to_source_id');
  if (!Array.isArray(o.customFields)) drop.push('custom_fields'); // never send a partial jsonb
  for (const [key, col] of [['createdAt', 'source_created_at'], ['updatedAt', 'source_updated_at'], ['lastStatusChangeAt', 'last_status_change_at'], ['lastStageChangeAt', 'last_stage_change_at']]) {
    if (absent(key)) drop.push(col);
  }
  for (const k of drop) delete row[k];
  return row;
}

// ---------- core -> board (GHL search shape) ----------
// core keeps one value per custom field. Rebuild the GHL entry the board reads:
// strings -> fieldValueString, arrays -> fieldValueArray, date-picker ids -> fieldValueDate
// (Unix ms, as GHL sends it), other numbers -> fieldValueNumber.
export function toCustomFields(map, dateFieldIds = []) {
  const dates = new Set(dateFieldIds);
  return Object.entries(map || {}).filter(([, v]) => v !== null && v !== undefined).map(([id, v]) => {
    if (dates.has(id) && (typeof v === 'number' || typeof v === 'string')) {
      return { id, fieldValueDate: typeof v === 'string' && /^\d{10,13}$/.test(v) ? Number(v) : v };
    }
    if (Array.isArray(v)) return { id, fieldValueArray: v };
    if (typeof v === 'number') return { id, fieldValueNumber: v };
    if (typeof v === 'string') return { id, fieldValueString: v };
    return { id, fieldValue: v };
  });
}

const orUndefined = v => (v === null || v === undefined || v === '' ? undefined : v);
// One row of coreStore.wonJobs -> the opportunity fields the board and logistics read.
export function toBoardOpportunity(row, dateFieldIds = []) {
  const contactName = orUndefined(row.contact_name) ?? orUndefined([row.contact_first_name, row.contact_last_name].filter(Boolean).join(' '));
  const contact = row.contact_source_id ? {
    id: row.contact_source_id,
    name: contactName,
    companyName: orUndefined(row.contact_company_name) ?? orUndefined(row.company_name),
    email: orUndefined(row.contact_email),
    phone: orUndefined(row.contact_phone),
    tags: Array.isArray(row.contact_tags) ? row.contact_tags : undefined,
  } : undefined;
  const value = row.monetary_value === null || row.monetary_value === undefined ? undefined : Number(row.monetary_value);
  return {
    id: row.source_id,
    name: row.name ?? undefined,
    status: row.status,
    contactId: row.contact_source_id ?? undefined,
    contact,
    customFields: toCustomFields(typeof row.custom_fields === 'string' ? JSON.parse(row.custom_fields) : row.custom_fields, dateFieldIds),
    monetaryValue: value,
    pipelineStageId: row.stage_source_id ?? undefined,
    pipelineId: row.pipeline_source_id ?? undefined,
  };
}
