// Job cost Google Sheet, the same way the Estimating Desk does cost sheets:
// Make makes the Google Sheet in the job cost Drive folder, the board keeps
// which sheet belongs to which job, and the board writes the values straight
// into the sheet with the Google service account (lib/google-sheets.mjs).
//
//   GET  /api/job-cost-sheet?jobId=...                    the job's sheet link + last sync
//   POST { action: 'create', jobId, ... }                 asks Make for a new sheet, then fills it
//   POST { action: 'link', jobId, sheetUrl, ... }         use a sheet made by hand instead
//   POST { action: 'sync', jobId, ifLinked, ... }         rewrite the Job Cost tab now
//   POST from Make (header x-make-secret = JOB_COST_SHEET_SECRET) { jobId, fileId | url }
//        links a sheet Make made later (when it didn't answer the create call in time)
// Board calls may send jobName, clientName, address, value and changeOrders
// [{ name, value }] as the board shows them (GHL values); the saved record fills gaps.
import { db, ensureSchema } from './db.mjs';
import { json, errorResponse, authorizeRead, authorizeWrite } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { jobRecord } from '../../lib/store.mjs';
import { sessionFromRequest, secretMatches } from '../../lib/session.mjs';
import { normalizeRates } from '../../lib/job-cost.mjs';
import { buildJobCostSheet } from '../../lib/job-cost-sheet.mjs';
import { writeJobCostSheet, explainSheetError, normalizeFileId } from '../../lib/google-sheets.mjs';

const sheetUrl = id => `https://docs.google.com/spreadsheets/d/${id}/edit`;
const text = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
const money = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
const pacificNow = () => new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

async function linkRow(sql, jobId) {
  const [row] = await sql`select job_id, file_id, synced_at, synced_by, last_error from job_cost_sheets where job_id = ${jobId}`;
  return row || null;
}
const view = row => row ? { linked: true, fileId: row.file_id, url: sheetUrl(row.file_id), syncedAt: row.synced_at, syncedBy: row.synced_by, lastError: row.last_error } : { linked: false };
async function saveLink(sql, jobId, fileId, by) {
  await sql`insert into job_cost_sheets (job_id, file_id, created_by) values (${jobId}, ${fileId}, ${by})
    on conflict (job_id) do update set file_id = excluded.file_id, last_error = '', updated_at = now()`;
}

async function sync(sql, jobId, body, by, origin) {
  const link = await linkRow(sql, jobId);
  if (!link) return { ok: true, linked: false };
  const [row] = await sql`select * from job_shared_state where job_id = ${jobId}`;
  if (!row) throw new StateError('This job has no board record yet.', 404);
  const rec = jobRecord(row);
  const [rates] = await sql`select value from dispatch_settings where key = 'jobCostRates'`;
  let changeOrders = Array.isArray(body.changeOrders) ? body.changeOrders.slice(0, 50).map(c => ({ name: text(c?.name, 120), value: money(c?.value) ?? 0 })) : null;
  if (!changeOrders) {
    const cos = await sql`select data from job_shared_state where data->>'parentJobId' = ${jobId}`;
    changeOrders = cos.map(c => ({ name: text(c.data?.changeOrderName || c.data?.jobAddress || 'Change order', 120), value: money(c.data?.monetaryValue) ?? 0 }));
  }
  const built = buildJobCostSheet(rec, {
    jobName: text(body.jobName) || rec.jobAddress || rec.closedJobName || '', clientName: text(body.clientName) || rec.clientName || rec.closedClientName || '',
    address: text(body.address) || rec.jobAddress || '', value: money(body.value) ?? money(rec.monetaryValue) ?? 0, changeOrders,
    rates: normalizeRates(rates?.value), receiptUrl: id => `${origin}/api/receipt?id=${id}`, updatedAt: pacificNow(), updatedBy: by
  });
  try {
    const out = await writeJobCostSheet(link.file_id, built);
    await sql`update job_cost_sheets set synced_at = now(), synced_by = ${by}, last_error = '', updated_at = now() where job_id = ${jobId}`;
    return { ok: true, ...view({ ...link, synced_at: new Date().toISOString(), synced_by: by, last_error: '' }), ratesAdded: out.ratesAdded };
  } catch (error) {
    const message = explainSheetError(error);
    console.error('Job cost sheet sync failed', jobId, error.message);
    await sql`update job_cost_sheets set last_error = ${message}, updated_at = now() where job_id = ${jobId}`;
    throw new StateError(`Google Sheet not updated: ${message}`, 502);
  }
}

// Make answers the create call with the new sheet: JSON { fileId | spreadsheetId | url } or just the link.
function fileIdFromMake(raw) {
  try { const b = JSON.parse(raw); return normalizeFileId(b.fileId || b.file_id || b.spreadsheetId || b.spreadsheet_id || b.id || b.url || b.sheetUrl || b.webViewLink || ''); }
  catch { return normalizeFileId((String(raw).match(/https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+/) || [String(raw).trim()])[0]); }
}

export default async function handler(request) {
  try {
    const sql = db(); await ensureSchema(sql);
    const url = new URL(request.url), origin = process.env.URL || url.origin;
    if (request.method === 'GET') {
      await authorizeRead(request);
      const jobId = text(url.searchParams.get('jobId'), 120);
      if (!jobId) throw new StateError('jobId required');
      return json({ ok: true, ...view(await linkRow(sql, jobId)), makeReady: !!process.env.JOB_COST_SHEET_WEBHOOK_URL });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });

    // Make posting a sheet it made.
    if (request.headers.get('x-make-secret') != null) {
      const expected = process.env.JOB_COST_SHEET_SECRET || '';
      if (!expected) return json({ ok: false, error: 'Set JOB_COST_SHEET_SECRET in Netlify first.' }, 503);
      if (!secretMatches(request.headers.get('x-make-secret') || '', expected)) return json({ ok: false, error: 'Wrong x-make-secret' }, 401);
      const body = await request.json().catch(() => ({}));
      const jobId = text(body.jobId || body.opportunityId, 120), fileId = normalizeFileId(body.fileId || body.spreadsheetId || body.url || body.sheetUrl);
      if (!jobId || !fileId) throw new StateError('jobId and fileId (or the sheet url) are required');
      await saveLink(sql, jobId, fileId, 'Make');
      let synced = null;
      try { synced = await sync(sql, jobId, body, 'Make', origin); } catch (error) { synced = { ok: false, error: error.message }; }
      return json({ ok: true, jobId, fileId, url: sheetUrl(fileId), synced });
    }

    await authorizeWrite(request);
    let by = '';
    try { by = sessionFromRequest(request)?.name || ''; } catch { by = ''; }
    const body = await request.json().catch(() => { throw new StateError('Request body must be valid JSON'); });
    const jobId = text(body.jobId, 120);
    if (!jobId) throw new StateError('jobId required');

    if (body.action === 'sync') {
      const out = await sync(sql, jobId, body, by, origin);
      if (!out.linked && !body.ifLinked) throw new StateError('This job has no Google Sheet yet. Click Create Google Sheet first.');
      return json(out);
    }
    if (body.action === 'link') {
      const fileId = normalizeFileId(body.sheetUrl);
      if (!fileId) throw new StateError('Paste the full Google Sheet link (docs.google.com/spreadsheets/d/...).');
      await saveLink(sql, jobId, fileId, by);
      return json(await sync(sql, jobId, body, by, origin));
    }
    if (body.action === 'create') {
      if (await linkRow(sql, jobId)) return json(await sync(sql, jobId, body, by, origin));
      const hook = process.env.JOB_COST_SHEET_WEBHOOK_URL || '';
      if (!hook) throw new StateError('The Make scenario for new job cost sheets is not set up yet (JOB_COST_SHEET_WEBHOOK_URL). Paste a sheet link instead.', 503);
      const jobName = text(body.jobName) || jobId, clientName = text(body.clientName);
      const payload = { action: 'create_job_cost_sheet', jobId, opportunityId: jobId, jobName, clientName,
        sheetTitle: text(`Job Cost | ${[clientName, jobName].filter(Boolean).join(' | ')}`, 180), returnUrl: `${origin}/api/job-cost-sheet`, requestedBy: by, eventId: `jcs-${jobId}-${Date.now()}` };
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 20000);
      let raw = '';
      try {
        const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ctrl.signal });
        raw = await res.text();
        if (!res.ok) throw new StateError(`Make answered HTTP ${res.status}. Check the job cost sheet scenario in Make.`, 502);
      } catch (error) {
        if (error instanceof StateError) throw error;
        return json({ ok: true, linked: false, pending: true, message: 'Make is still making the sheet. It shows up here when Make sends it back.' });
      } finally { clearTimeout(timer); }
      const fileId = fileIdFromMake(raw);
      if (!fileId) return json({ ok: true, linked: false, pending: true, message: 'Make took the request but did not send the sheet back yet.' });
      await saveLink(sql, jobId, fileId, by);
      return json(await sync(sql, jobId, body, by, origin));
    }
    throw new StateError('Unknown action');
  } catch (error) { return errorResponse(error); }
}
