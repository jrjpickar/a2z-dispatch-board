import { mirrorIfEnabled, mirrorOpportunityEvent } from './core-store.mjs';
const ROOT = 'https://services.leadconnectorhq.com';
export async function ghl(path, options = {}) {
  const token = process.env.GHL_API_TOKEN;
  if (!token) throw new Error('GHL_API_TOKEN is missing');
  const response = await fetch(`${ROOT}${path}`, { ...options, signal: AbortSignal.timeout(options.timeoutMs || 12000), headers: {
    Authorization: `Bearer ${token}`, Version: '2021-07-28', Accept: 'application/json', 'Content-Type': 'application/json', ...options.headers
  } });
  if (!response.ok) {
    // Keep GHL's own reason (e.g. duplicate phone) so the board can show it.
    let reason = '';
    try { const body = await response.json(); reason = [body.message].flat().filter(Boolean).join('; ') || body.error || ''; } catch {}
    const error = new Error(`GHL HTTP ${response.status}${reason ? ': ' + reason : ''}`);
    error.status = response.status; error.reason = String(reason);
    throw error;
  }
  return response.json();
}
// stageId (optional) asks GHL for one pipeline stage only, so the board does not
// page through every won job ever in the pipeline. Callers still filter by stage.
export async function searchOpportunities(token, locationId, pipelineId, stageId) {
  const found = new Map();
  for (let page = 1; page <= 100; page++) {
    const params = new URLSearchParams({ location_id: locationId, pipeline_id: pipelineId, ...(stageId ? { pipeline_stage_id: stageId } : {}), status: 'won', limit: '100', page: String(page) });
    const payload = await ghl(`/opportunities/search?${params}`);
    if (!Array.isArray(payload.opportunities)) throw new Error('GHL returned an invalid opportunity list');
    const count = found.size;
    payload.opportunities.forEach(o => { if (o.id) found.set(o.id, o); });
    if (payload.opportunities.length < 100 || (payload.meta?.total != null && found.size >= Number(payload.meta.total))) return [...found.values()];
    if (found.size === count) throw new Error('GHL pagination did not advance');
  }
  throw new Error('GHL pagination limit exceeded; refusing to return a partial board');
}
// Contract (Demo) pipeline: the two stages the board shows as active jobs. Anything else in
// the pipeline (completed jobs) is not on the board, so the Comeback parent picker finds it by search.
export const DEMO_PIPELINE_ID = 'd5Ix1SlN3YpZ5gQewZUo';
export const DEMO_ACTIVE_STAGE_IDS = ['bb901617-1ec6-4f3c-8c77-27ccafb96404', 'd0817d3b-89c1-49e5-bdfc-b362ee10f830'];
// One GHL search (the query goes to GHL, nothing is paged): completed demo jobs matching text
// (address, client name, phone). Lost and abandoned jobs are left out.
export async function searchCompletedDemoJobs(query, limit = 20) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const pipelineId = process.env.DEMO_PIPELINE_ID || DEMO_PIPELINE_ID;
  const params = new URLSearchParams({ location_id: locationId, pipeline_id: pipelineId, q, status: 'all', limit: String(Math.min(50, limit * 2)) });
  const payload = await ghl(`/opportunities/search?${params}`);
  if (!Array.isArray(payload.opportunities)) throw new Error('GHL returned an invalid opportunity list');
  return payload.opportunities
    .filter(o => o && o.id && !DEMO_ACTIVE_STAGE_IDS.includes(o.pipelineStageId) && !/^(lost|abandoned)$/i.test(String(o.status || '')))
    .slice(0, limit)
    .map(o => ({ id: o.id, name: o.name || '', client: o.contact?.name || o.contact?.companyName || '', status: o.status || '', monetaryValue: o.monetaryValue ?? null }));
}
export function reportFieldIds() {
  return {
    reportDate: process.env.REPORT_DATE_FIELD_ID || 'rY3IebKlcBhAjWlaSSQm',
    reportTime: process.env.REPORT_TIME_FIELD_ID || 'WtpFGtiB7hgmTGTsHJAW',
    reportEndDate: process.env.REPORT_END_DATE_FIELD_ID || 'gPo421cmQiTMJP2EpkD4',
    reportEndTime: process.env.REPORT_END_TIME_FIELD_ID || 'XHoqx1ZNRcNRtwDCb4He'
  };
}
export function scheduleFields(data) {
  const ids = reportFieldIds();
  return Object.entries(ids).map(([key, id]) => ({ id, field_value: data[key] || '' }));
}
export async function syncJobSchedule(sql, jobId) {
  // Serialize the external PUT with saves/retries. The dispatch commit already succeeded.
  let putDone = false, written = null;
  const result = await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`job:${jobId}`}, 0))`;
    const [sync] = await tx`select * from dispatch_crm_sync where job_id = ${jobId}`;
    if (!sync?.pending) return { ok: true };
    const [row] = await tx`select data from job_shared_state where job_id = ${jobId}`;
    try {
      const response = await ghl(`/opportunities/${encodeURIComponent(jobId)}`, { method: 'PUT', body: JSON.stringify({ customFields: scheduleFields(row.data) }) });
      await tx`update dispatch_crm_sync set pending = false, last_error = null, updated_at = now() where job_id = ${jobId}`;
      putDone = true; written = response?.opportunity ?? null;
      return { ok: true };
    } catch (error) {
      await tx`update dispatch_crm_sync set last_error = ${error.message}, updated_at = now() where job_id = ${jobId}`;
      return { ok: false, error: 'Dispatch saved. GHL schedule sync needs a retry.' };
    }
  });
  // USE_CORE_STORAGE=true: copy what GHL saved into core (after the lock is released).
  // Never fails the save; errors are logged and dead-lettered in core.
  if (putDone) await mirrorIfEnabled(written, jobId);
  return result;
}

// ---------- Lead owner (GHL assigned user) ----------
const DEFAULT_LOCATION_ID = 'QUcu2PEAxPV1sQm1GQCq'; // (also used by searchCompletedDemoJobs above)
export async function listLocationUsers() {
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  // Location users endpoint; token needs the users.readonly scope.
  const payload = await ghl(`/users/?${new URLSearchParams({ locationId })}`, { headers: { Version: '2021-07-28' } });
  return (Array.isArray(payload.users) ? payload.users : [])
    .filter(u => u && u.id && !u.deleted)
    .map(u => ({ id: u.id, name: u.name || [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || u.id, email: u.email || '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
// Called after a booking returns its opportunity ID. Only fills blanks:
// a contact that already has an owner keeps them, and the opportunity gets
// whoever ends up owning the contact if it has no assignee of its own.
export async function fillLeadOwner(opportunityId, requestedUserId) {
  const userId = String(requestedUserId || process.env.DEFAULT_ASSIGNED_USER_ID || '').trim();
  if (!userId) return { status: 'skipped', reason: 'no user selected' };
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(userId)) return { status: 'skipped', reason: 'invalid user id' };
  const { opportunity } = await ghl(`/opportunities/${encodeURIComponent(opportunityId)}`);
  const contactId = opportunity?.contactId || opportunity?.contact?.id || '';
  const result = { status: 'ok', contact: 'unchanged', opportunity: 'unchanged', contactId };
  let owner = opportunity?.assignedTo || '';
  if (contactId) {
    const { contact } = await ghl(`/contacts/${encodeURIComponent(contactId)}`);
    if (contact?.assignedTo) owner = contact.assignedTo;
    else {
      await ghl(`/contacts/${encodeURIComponent(contactId)}`, { method: 'PUT', body: JSON.stringify({ assignedTo: userId }) });
      result.contact = 'assigned';
      owner = userId;
    }
  }
  if (!opportunity?.assignedTo) {
    const change = await ghl(`/opportunities/${encodeURIComponent(opportunityId)}`, { method: 'PUT', body: JSON.stringify({ assignedTo: owner || userId }) });
    await mirrorOpportunityEvent(change?.opportunity, 'updated', opportunityId);
    result.opportunity = 'assigned';
  }
  result.assignedTo = owner || userId;
  return result;
}

// ---------- Contact search (admin "Add worker from GHL") ----------
// Token needs contacts.readonly. Tries the v2 search endpoint, then the
// older query endpoint if the first isn't available on this token.
export function contactSummary(c) {
  const name = c.contactName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || c.phone || c.id;
  return { id: c.id, name: String(name).replace(/\s+/g, ' ').trim(), firstName: c.firstName || '', lastName: c.lastName || '', phone: c.phone || '', email: c.email || '', tags: Array.isArray(c.tags) ? c.tags.slice(0, 6) : [] };
}
// "(714) 555-0100", "714-555-0100", "17145550100" -> "+17145550100". Other
// countries must be typed with their + code. Returns '' for a blank phone.
export function normalizeContactPhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  throw Object.assign(new Error('Enter a 10-digit phone number (or +country code).'), { status: 400 });
}
// Admin edit: writes first/last name and phone straight to the GHL contact.
// customFields (optional) rides along in the same PUT, e.g. the Temperature field.
export async function updateContactNamePhone(contactId, { firstName, lastName, phone, customFields }) {
  const body = { firstName: String(firstName || '').trim(), lastName: String(lastName || '').trim(), phone: normalizeContactPhone(phone) };
  body.name = [body.firstName, body.lastName].filter(Boolean).join(' ');
  if (Array.isArray(customFields) && customFields.length) body.customFields = customFields;
  const { contact } = await ghl(`/contacts/${encodeURIComponent(contactId)}`, { method: 'PUT', body: JSON.stringify(body) });
  return contactSummary({ ...(contact || {}), id: contact?.id || contactId, firstName: contact?.firstName ?? body.firstName, lastName: contact?.lastName ?? body.lastName, phone: contact?.phone ?? body.phone, contactName: '' , name: '' });
}
// Book Job client search: name, phone (as +1XXXXXXXXXX when it is a US number) and address.
export function clientSummary(c) {
  const base = contactSummary(c);
  const address = [c.address1, c.city, [c.state, c.postalCode].filter(Boolean).join(' ')].map(v => String(v || '').trim()).filter(Boolean).join(', ');
  let phone = '';
  try { phone = normalizeContactPhone(c.phone); } catch { phone = String(c.phone || ''); }
  return { id: base.id, name: base.name, firstName: base.firstName, lastName: base.lastName, phone, email: base.email, address, companyName: String(c.companyName || '') };
}
export async function searchContacts(query, limit = 20, summary = contactSummary) {
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const q = String(query || '').trim().slice(0, 80);
  if (q.length < 2) return [];
  let contacts;
  try {
    const payload = await ghl('/contacts/search', { method: 'POST', body: JSON.stringify({ locationId, pageLimit: limit, query: q }) });
    contacts = payload.contacts;
  } catch (error) {
    const payload = await ghl(`/contacts/?${new URLSearchParams({ locationId, query: q, limit: String(limit) })}`);
    contacts = payload.contacts;
  }
  return (Array.isArray(contacts) ? contacts : []).filter(c => c && c.id).map(summary);
}
export async function getContact(contactId) {
  const { contact } = await ghl(`/contacts/${encodeURIComponent(contactId)}`);
  if (!contact?.id) throw new Error('Contact not found');
  return contactSummary(contact);
}

// ---------- Change orders ----------
// Linking a job as a change order moves its opportunity into the Change Order
// pipeline (status stays won so it stays on the board). The stage is
// CHANGE_ORDER_STAGE_ID if set, otherwise the pipeline's first stage.
export const DEFAULT_CHANGE_ORDER_PIPELINE_ID = 'Nvk3EKhRzg5omo4BLCOK';
export const changeOrderPipelineId = () => process.env.CHANGE_ORDER_PIPELINE_ID || DEFAULT_CHANGE_ORDER_PIPELINE_ID;
// ---------- Comebacks ----------
// Fix-up visits on a contract job. Booked from the board as a Comeback; the opportunity
// lives in the Comebacks pipeline (Scheduled, Completed). No default id: set
// COMEBACK_PIPELINE_ID in Netlify. COMEBACK_COMPLETED_STAGE_ID (optional) keeps finished
// comebacks off the board.
export const comebackPipelineId = () => String(process.env.COMEBACK_PIPELINE_ID || '').trim();
export const comebackCompletedStageId = () => String(process.env.COMEBACK_COMPLETED_STAGE_ID || '').trim();
// Writes the opportunity's dollar value (a Comeback's value is its job cost, negative).
export async function setOpportunityValue(opportunityId, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Opportunity value must be a number');
  const change = await ghl(`/opportunities/${encodeURIComponent(opportunityId)}`, { method: 'PUT', body: JSON.stringify({ monetaryValue: n }) });
  await mirrorOpportunityEvent(change?.opportunity, 'updated', opportunityId);
  return { ok: true, value: n };
}
async function pipelineStageId(pipelineId, label) {
  if (process.env.COMEBACK_STAGE_ID && label === 'Comebacks') return process.env.COMEBACK_STAGE_ID;
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const payload = await ghl(`/opportunities/pipelines?${new URLSearchParams({ locationId })}`);
  const pipeline = (Array.isArray(payload.pipelines) ? payload.pipelines : []).find(p => p && p.id === pipelineId);
  if (!pipeline) throw new Error(`${label} pipeline ${pipelineId} was not found in GHL. Check COMEBACK_PIPELINE_ID.`);
  const stages = Array.isArray(pipeline.stages) ? [...pipeline.stages].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0)) : [];
  if (!stages[0]?.id) throw new Error(`${label} pipeline has no stages in GHL (set COMEBACK_STAGE_ID)`);
  return stages[0].id;
}
// Books a Comeback in GHL from the server (no Make): finds or makes the contact, creates the
// opportunity in the Comebacks pipeline (first stage, Scheduled, or COMEBACK_STAGE_ID; status
// won so it stays on the board), then reads it back and moves it if GHL put it anywhere else.
export async function createComebackOpportunity(payload) {
  const pipelineId = comebackPipelineId();
  if (!pipelineId) throw new Error('COMEBACK_PIPELINE_ID is not set');
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  let contactId = String(payload.clientContactId || '').trim();
  if (!contactId) {
    const phone = normalizeContactPhone(payload.clientPhone) || payload.clientPhone;
    const made = await ghl('/contacts/upsert', { method: 'POST', body: JSON.stringify({ locationId, firstName: payload.firstName, lastName: payload.lastName, phone, ...(payload.clientEmail ? { email: payload.clientEmail } : {}) }) });
    contactId = made.contact?.id || '';
  }
  if (!contactId) throw new Error('GHL did not return a contact for this client');
  const stageId = await pipelineStageId(pipelineId, 'Comebacks');
  const value = Number(payload.monetaryValue);
  const body = { pipelineId, locationId, name: String(payload.jobAddress || '').trim(), pipelineStageId: stageId, status: 'won', contactId,
    monetaryValue: Number.isFinite(value) && value >= 0 ? value : 0,
    ...(payload.assignedUserId ? { assignedTo: payload.assignedUserId } : {}), customFields: scheduleFields(payload) };
  const { opportunity } = await ghl('/opportunities/', { method: 'POST', body: JSON.stringify(body) });
  if (!opportunity?.id) throw new Error('GHL did not return the new opportunity id');
  await mirrorOpportunityEvent(opportunity, 'created');
  let moved = false;
  const check = (await ghl(`/opportunities/${encodeURIComponent(opportunity.id)}`)).opportunity;
  if (check && (check.pipelineId !== pipelineId || check.pipelineStageId !== stageId)) {
    const change = await ghl(`/opportunities/${encodeURIComponent(opportunity.id)}`, { method: 'PUT', body: JSON.stringify({ pipelineId, pipelineStageId: stageId, status: 'won' }) });
    await mirrorOpportunityEvent(change?.opportunity, 'updated', opportunity.id);
    moved = true;
  }
  return { id: opportunity.id, contactId, pipelineId, pipelineStageId: stageId, moved };
}
async function changeOrderStageId(pipelineId) {
  if (process.env.CHANGE_ORDER_STAGE_ID) return process.env.CHANGE_ORDER_STAGE_ID;
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const payload = await ghl(`/opportunities/pipelines?${new URLSearchParams({ locationId })}`);
  const pipeline = (Array.isArray(payload.pipelines) ? payload.pipelines : []).find(p => p && p.id === pipelineId);
  const stages = Array.isArray(pipeline?.stages) ? [...pipeline.stages].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0)) : [];
  if (!stages[0]?.id) throw new Error('Change Order pipeline has no stages in GHL (set CHANGE_ORDER_STAGE_ID)');
  return stages[0].id;
}
// Safe to call again: an opportunity already in the pipeline is left alone.
export async function moveToChangeOrderPipeline(opportunityId) {
  const pipelineId = changeOrderPipelineId();
  const { opportunity } = await ghl(`/opportunities/${encodeURIComponent(opportunityId)}`);
  if (!opportunity?.id) throw new Error('Opportunity not found in GHL');
  if (opportunity.pipelineId === pipelineId) return { status: 'already', pipelineId, pipelineStageId: opportunity.pipelineStageId };
  const pipelineStageId = await changeOrderStageId(pipelineId);
  const response = await ghl(`/opportunities/${encodeURIComponent(opportunityId)}`, { method: 'PUT', body: JSON.stringify({ pipelineId, pipelineStageId, status: 'won' }) });
  // USE_CORE_STORAGE=true: the board reads pipelines from core, so copy the move there too.
  await mirrorIfEnabled(response?.opportunity ?? null, opportunityId);
  return { status: 'moved', pipelineId, pipelineStageId, fromPipelineId: opportunity.pipelineId || '' };
}

// ---------- Worker temperature (GHL contact custom field {{contact.temperature}}) ----------
// Token needs contacts.readonly. Field id defaults to A2Z's Temperature field;
// GHL_TEMPERATURE_FIELD_ID overrides it.
export const TEMPERATURE_FIELD_KEY = 'contact.temperature';
export const DEFAULT_TEMPERATURE_FIELD_ID = 'xOi9gCcAt2UvgA6POHMB'; // A2Z's Temperature field
// lookup = true finds the field by key instead (only if the field is ever recreated in GHL).
export async function temperatureFieldId({ lookup = false } = {}) {
  if (process.env.GHL_TEMPERATURE_FIELD_ID) return process.env.GHL_TEMPERATURE_FIELD_ID;
  if (!lookup) return DEFAULT_TEMPERATURE_FIELD_ID;
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const payload = await ghl(`/locations/${encodeURIComponent(locationId)}/customFields?${new URLSearchParams({ model: 'contact' })}`);
  const fields = Array.isArray(payload.customFields) ? payload.customFields : [];
  const key = f => String(f.fieldKey || '').replace(/^\{\{\s*|\s*\}\}$/g, '').toLowerCase();
  const field = fields.find(f => key(f) === TEMPERATURE_FIELD_KEY) || fields.find(f => String(f.name || '').trim().toLowerCase() === 'temperature');
  if (!field) throw new Error('No Temperature custom field on GHL contacts');
  return field.id;
}
// Reads one contact's value for a custom field id ('' when blank).
export function customFieldValue(contact, fieldId) {
  const list = Array.isArray(contact?.customFields) ? contact.customFields : Array.isArray(contact?.customField) ? contact.customField : [];
  const hit = list.find(f => f && (f.id === fieldId || f.fieldId === fieldId || f.customFieldId === fieldId));
  const value = hit ? (hit.value ?? hit.field_value ?? hit.fieldValue ?? '') : '';
  return Array.isArray(value) ? value.filter(Boolean).join(', ') : String(value ?? '').trim();
}
export async function getContactRaw(contactId) {
  const { contact } = await ghl(`/contacts/${encodeURIComponent(contactId)}`, { timeoutMs: 3500 });
  if (!contact?.id) throw new Error('Contact not found');
  return contact;
}
// Finds a contact by phone (for roster workers that came without a contact id).
export async function findContactIdByPhone(phone) {
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  let number;
  try { number = normalizeContactPhone(phone); } catch { return ''; }
  if (!number) return '';
  const payload = await ghl(`/contacts/search/duplicate?${new URLSearchParams({ locationId, number })}`, { timeoutMs: 3500 });
  return payload?.contact?.id || '';
}

// ---------- Worker temperature: admin edit (written to GHL) ----------
// Token needs contacts.write (already needed for Edit worker name/phone).
export const DEFAULT_TEMPERATURE_OPTIONS = ['Hot', 'Warm', 'Cold'];
let temperatureOptionsCache = null; // per warm instance
// The dropdown's choices as set up in GHL. Falls back to Hot/Warm/Cold when the
// token can't read custom field settings (locations/customFields.readonly).
export async function temperatureOptions() {
  if (temperatureOptionsCache) return temperatureOptionsCache;
  try {
    const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
    const fieldId = await temperatureFieldId();
    const payload = await ghl(`/locations/${encodeURIComponent(locationId)}/customFields/${encodeURIComponent(fieldId)}`, { timeoutMs: 4000 });
    const field = payload.customField || payload;
    const raw = Array.isArray(field?.picklistOptions) ? field.picklistOptions : Array.isArray(field?.options) ? field.options : [];
    const options = [...new Set(raw.map(o => String(typeof o === 'object' ? (o?.label ?? o?.value ?? '') : o).trim()).filter(Boolean))].slice(0, 20);
    if (options.length) return (temperatureOptionsCache = options);
  } catch (error) { console.warn('Temperature options not readable from GHL, using Hot/Warm/Cold:', error.message); }
  return DEFAULT_TEMPERATURE_OPTIONS;
}
// Matches what an admin picked to one of the options ('' clears it). Throws on anything else.
export function pickTemperature(value, options) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  const hit = (options || DEFAULT_TEMPERATURE_OPTIONS).find(o => o.toLowerCase() === v.toLowerCase());
  if (!hit) throw Object.assign(new Error(`Temperature must be one of: ${(options || DEFAULT_TEMPERATURE_OPTIONS).join(', ')}.`), { status: 400 });
  return hit;
}
// Contact summary plus its current Temperature (for the admin Edit worker form).
export async function getWorkerContact(contactId) {
  const { contact } = await ghl(`/contacts/${encodeURIComponent(contactId)}`);
  if (!contact?.id) throw new Error('Contact not found');
  return { ...contactSummary(contact), temperature: customFieldValue(contact, await temperatureFieldId()).slice(0, 60) };
}

// ---------- Tags (Labor board > Tag) ----------
// Token needs contacts.write. GHL keeps the contact's other tags (this only adds).
export async function addContactTags(contactId, tags) {
  return ghl(`/contacts/${encodeURIComponent(contactId)}/tags`, { method: 'POST', body: JSON.stringify({ tags }), timeoutMs: 5000 });
}
// The location's existing tags, for the board's suggestions. Token needs locations/tags.readonly.
export async function listLocationTags() {
  const locationId = process.env.GHL_LOCATION_ID || DEFAULT_LOCATION_ID;
  const payload = await ghl(`/locations/${encodeURIComponent(locationId)}/tags`, { timeoutMs: 5000 });
  return [...new Set((Array.isArray(payload.tags) ? payload.tags : []).map(t => String(t?.name || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}
