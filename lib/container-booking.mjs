// Standalone container jobs in GHL and their Slack posts, done by this server.
// Replaces the Make scenario "bookContainer" (BOOK_CONTAINER_WEBHOOK). Add-ons on a parent job
// never come here: they live only in logistics_move_state, and the parent opportunity is not touched.
import { StateError } from './state.mjs';
import { mirrorConfirmed } from './core-store.mjs';
import { ghl, findContactIdByPhone, normalizeContactPhone, temperatureFieldId } from './ghl.mjs';
import { createSlackCaller, slackEscape } from './slack-live.mjs';

const LOCATION_ID = 'QUcu2PEAxPV1sQm1GQCq';
const PIPELINE_ID = 'F8i8hB7E5xHrJbJUXFr4';
// Container pipeline stages, as the Make scenario had them.
export const CONTAINER_STAGES = {
  booked: '40d4da41-f3e9-4c23-b17b-aeb4bc20a528',
  completed: '5916f89e-cc97-4f30-ac47-7c29b9684436',
  cancelled: 'f071b11b-0fd5-4a06-9efc-b678fec3d422'
};
export const PAYMENT_TERMS_FIELD_ID = 'BwN7kfnItvL7e0k2UMId';
export const CONTAINER_TERMS = ['net-1', 'net-7', 'net-30', 'net-45', 'net-60'];
const SLACK_CHANNEL = 'C0BMKLTS5CK';
const locationId = () => process.env.GHL_LOCATION_ID || LOCATION_ID;
const pipelineId = () => process.env.CONTAINER_PIPELINE_ID || PIPELINE_ID;
const trimmed = value => String(value ?? '').trim();

export function checkContainerFields(p) {
  const missing = [['firstName', 'client first name'], ['lastName', 'client last name'], ['jobAddress', 'delivery address']]
    .filter(([key]) => !trimmed(p[key])).map(([, label]) => label);
  if (missing.length) throw new StateError(`Missing ${missing.join(', ')}.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed(p.reportDate))) throw new StateError('Report date is required.');
  if (!/^\d{2}:\d{2}$/.test(trimmed(p.reportTime))) throw new StateError('Report time is required.');
  if (!CONTAINER_TERMS.includes(p.paymentTerms)) throw new StateError('Pick Payment Terms.');
  if (!trimmed(p.clientContactId)) {
    let phone = '';
    try { phone = normalizeContactPhone(p.clientPhone); } catch {}
    if (!phone) throw new StateError('Enter the client phone (10 digits), or pick an existing client.');
  }
  moneyFields(p);
}

// A blank value is left out, so it never overwrites the amount in GHL with 0.
function moneyFields(p) {
  if (p.monetaryValue == null || trimmed(p.monetaryValue) === '') return {};
  const value = Number(p.monetaryValue);
  if (!Number.isFinite(value) || value < 0) throw new StateError('Enter a valid, nonnegative container value.');
  return { monetaryValue: value };
}
const termsFields = p => CONTAINER_TERMS.includes(p.paymentTerms) ? { customFields: [{ id: PAYMENT_TERMS_FIELD_ID, field_value: p.paymentTerms }] } : {};

// An existing contact is reused as it is. Only a new one gets a name and Temperature = Hot.
async function contactFor(p) {
  if (trimmed(p.clientContactId)) return trimmed(p.clientContactId);
  const found = await findContactIdByPhone(p.clientPhone);
  if (found) return found;
  const { contact } = await ghl('/contacts/upsert', { method: 'POST', body: JSON.stringify({
    locationId: locationId(), firstName: p.firstName, lastName: p.lastName, phone: normalizeContactPhone(p.clientPhone),
    customFields: [{ id: await temperatureFieldId(), field_value: 'Hot' }]
  }) });
  if (!contact?.id) throw new Error('GHL did not return a contact for this client');
  return contact.id;
}

// error.notCreated = true: GHL definitely has no new opportunity, so booking again is safe.
export async function createContainerOpportunity(p) {
  let contactId;
  try { contactId = await contactFor(p); }
  catch (error) { throw Object.assign(error, { notCreated: true }); }
  let opportunity;
  try {
    ({ opportunity } = await ghl('/opportunities/', { method: 'POST', body: JSON.stringify({
      locationId: locationId(), pipelineId: pipelineId(), pipelineStageId: CONTAINER_STAGES.booked,
      name: trimmed(p.jobAddress), status: 'won', contactId, ...moneyFields(p), ...termsFields(p)
    }) }));
  } catch (error) {
    // A 4xx is a refusal. A timeout or 5xx can still have created it.
    throw Object.assign(error, { notCreated: error.status >= 400 && error.status < 500 && error.status !== 408 });
  }
  if (!opportunity?.id) throw new Error('GHL did not return the new opportunity id');
  return opportunity;
}

// After a create GHL did not answer: the one container job with this name made since then.
// Nothing, or more than one, returns null (a person has to look).
export async function findCreatedContainer(p, since) {
  const name = trimmed(p.jobAddress);
  const params = new URLSearchParams({ location_id: locationId(), pipeline_id: pipelineId(), q: name, status: 'all', limit: '100' });
  const { opportunities } = await ghl(`/opportunities/search?${params}`);
  const hits = (Array.isArray(opportunities) ? opportunities : [])
    .filter(o => o?.id && trimmed(o.name) === name && Date.parse(o.createdAt) >= since);
  return hits.length === 1 ? hits[0] : null;
}

// Complete, cancel and edit. Each is one PUT with fixed values, so a retry is safe.
export async function applyContainerChange(p) {
  if (p.targetType === 'job_addon' || p.bookingMode === 'job_addon') throw new Error('Add-on moves are saved on the board only; the parent job was not changed.');
  const id = trimmed(p.opportunityId || p.jobId);
  if (!id) throw new Error('Container update has no opportunity id');
  const [operation, body] = {
    complete: ['completed', { pipelineStageId: CONTAINER_STAGES.completed, status: 'won' }],
    cancel: ['cancelled', { pipelineStageId: CONTAINER_STAGES.cancelled, status: 'lost' }],
    update_job: ['updated', { ...(trimmed(p.jobAddress) ? { name: trimmed(p.jobAddress) } : {}), ...moneyFields(p), ...termsFields(p) }]
  }[p.action] || [];
  if (!operation) throw new Error(`Unknown container action: ${p.action}`);
  if (!Object.keys(body).length) return;
  const { opportunity } = await ghl(`/opportunities/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
  await mirrorConfirmed(opportunity, operation, id);
}

/* ---------- Slack: the address as a post, the details in its thread ---------- */
export function containerSlackRun(event, p, jobId) {
  const fields = event === 'containerBooked'
    ? [p.reportDate, p.reportEndDate, p.paymentTerms, p.movementType, p.equipment, p.monetaryValue, p.containerSize, p.reportTime, p.reportEndTime, p.scopeOfWork]
    : [p.reportDate, p.reportEndDate, p.equipment, p.scopeOfWork, p.monetaryValue, p.invoiceLink];
  return { action: event, jobId, opportunityId: jobId, jobAddress: trimmed(p.jobAddress), details: fields.map(trimmed).filter(Boolean).join('..') };
}

export async function sendContainerSlack(p, fetchImpl = globalThis.fetch) {
  const token = trimmed(process.env.SLACK_BOT_TOKEN_3);
  if (!token) throw new Error('SLACK_BOT_TOKEN_3 is not set in Netlify. Add it, then Retry.');
  const channel = trimmed(process.env.SLACK_LOGISTICS_CHANNEL) || SLACK_CHANNEL;
  const call = createSlackCaller(fetchImpl);
  const post = body => call(token, 'chat.postMessage', { channel, unfurl_links: false, ...body }, { post: true, signal: AbortSignal.timeout(8000) });
  const root = await post({ text: slackEscape(p.jobAddress) || 'Container job' });
  if (p.details) await post({ text: slackEscape(p.details), thread_ts: root.ts });
}
