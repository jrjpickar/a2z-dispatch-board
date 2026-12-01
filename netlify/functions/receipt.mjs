// Receipt uploads for the job cost tally (lib/receipt.mjs does the reading).
//   POST { jobId, mimeType, data (base64) }  stores the file, reads it with Gemini.
//        Answer: { receiptId, extracted | null, engine, readError, needsBackup, duplicate }
//   POST { receiptId, engine: 'cloudflare' }  reads a stored receipt with the backup.
//   POST { action: 'send_to_make', receiptId, jobId, jobName }  sends the stored receipt to
//        Make (RECEIPT_WEBHOOK_URL) once, flow "receipt_upload", file as base64
//        (file_base64, opportunity_name, opportunityId, like the Jobs Awarded upload).
//   GET ?id=rc-...                            serves the file (signed in).
// Files live in Netlify Blobs (store "receipts"). The id is the file's hash, so the
// same file uploaded twice is flagged as a duplicate and not read (or paid for) again.
import { createHash } from 'node:crypto';
import { authorizeWrite, authorizeRead, json, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { sessionFromRequest } from '../../lib/session.mjs';
import { readWithGemini, readWithCloudflare } from '../../lib/receipt.mjs';

const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
// 3.5 MB: as base64 that is about 4.7 MB, under Make's 5 MB webhook limit (receipts go to Make too).
const MAX_BYTES = 3.5 * 1024 * 1024;
const ID = /^rc-[a-f0-9]{32}$/;
const RECEIPT_WEBHOOK = () => process.env.RECEIPT_WEBHOOK_URL || 'https://hook.us2.make.com/18ie2t0ygwf7qjkial7glselkmv69o5w';
const fileSafe = v => String(v ?? '').replace(/[\\/:*?"<>|\u0000-\u001F]/g, ' ').replace(/\s*[\u2014\u2013]\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
let storePromise;
const store = () => storePromise ||= import('@netlify/blobs').then(({ getStore }) => getStore({ name: 'receipts', consistency: 'strong' }));

async function readBody(request) {
  if (!(request.headers.get('content-type') || '').toLowerCase().includes('application/json')) throw new StateError('Content-Type must be application/json', 415);
  const raw = await request.text();
  if (raw.length > MAX_BYTES * 1.4 + 2000) throw new StateError('That file is too big. Receipts can be up to 3.5 MB.', 413);
  try { return JSON.parse(raw); } catch { throw new StateError('Request body must be valid JSON'); }
}
async function readWith(engine, file) {
  try {
    const extracted = engine === 'cloudflare' ? await readWithCloudflare(file) : await readWithGemini(file);
    return { extracted, engine, readError: '' };
  } catch (error) {
    console.warn(`Receipt read failed (${engine}):`, error.message);
    return { extracted: null, engine, readError: error.message };
  }
}

export default async function handler(request) {
  try {
    const blobs = await store();
    if (request.method === 'GET') {
      await authorizeRead(request);
      const id = new URL(request.url).searchParams.get('id') || '';
      if (!ID.test(id)) throw new StateError('Receipt not found', 404);
      const found = await blobs.getWithMetadata(id, { type: 'arrayBuffer' });
      if (!found) throw new StateError('Receipt not found', 404);
      const type = found.metadata?.mimeType || 'application/octet-stream';
      return new Response(found.data, { headers: { 'content-type': type, 'cache-control': 'private, max-age=86400', 'content-disposition': `inline; filename="receipt-${id.slice(3, 11)}.${TYPES[type] || 'bin'}"`, 'x-content-type-options': 'nosniff' } });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    await authorizeWrite(request);
    const body = await readBody(request);
    let by = '';
    try { by = sessionFromRequest(request)?.name || ''; } catch { by = ''; }

    // Send a stored receipt to Make once (Drive upload + Slack thread in Make).
    if (body.action === 'send_to_make') {
      if (!ID.test(body.receiptId || '')) throw new StateError('Receipt not found', 404);
      const sent = await blobs.get(`make/${body.receiptId}`, { type: 'json' });
      if (sent) return json({ ok: true, alreadySent: true, sentAt: sent.sentAt });
      const found = await blobs.getWithMetadata(body.receiptId, { type: 'arrayBuffer' });
      if (!found) throw new StateError('Receipt not found', 404);
      const meta = found.metadata || {}, read = (await blobs.get(`read/${body.receiptId}`, { type: 'json' })) || {};
      const x = read.extracted || {}, ext = TYPES[meta.mimeType] || 'bin';
      const jobId = String(body.jobId || meta.jobId || '').slice(0, 120), jobName = fileSafe(body.jobName) || jobId;
      const fileName = fileSafe(['Receipt', jobName, x.date || String(meta.uploadedAt || '').slice(0, 10), x.vendor].filter(Boolean).join(' ')) + '.' + ext;
      const origin = process.env.URL || new URL(request.url).origin;
      const payload = {
        flow: 'receipt_upload', eventId: `receipt-${body.receiptId}`, opportunityId: jobId, jobId, opportunity_name: jobName,
        file_base64: Buffer.from(found.data).toString('base64'), fileName, fileExtension: ext, mimeType: meta.mimeType || '',
        receiptId: body.receiptId, receiptUrl: `${origin}/api/receipt?id=${body.receiptId}`,
        vendor: x.vendor || '', receiptDate: x.date || '', total: x.total || 0, subtotal: x.subtotal || 0, tax: x.tax || 0, costType: x.type || '', summary: x.summary || '',
        readBy: read.engine || '', uploadedBy: meta.uploadedBy || by, uploadedAt: meta.uploadedAt || new Date().toISOString()
      };
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 9000);
      try {
        const res = await fetch(RECEIPT_WEBHOOK(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ctrl.signal });
        if (!res.ok) throw new StateError(`Make answered HTTP ${res.status} for the receipt.`, 502);
      } catch (error) {
        if (error instanceof StateError) throw error;
        throw new StateError(ctrl.signal.aborted ? 'Make did not answer in time. The receipt is saved on the board.' : `Could not reach Make: ${error.message}`, 502);
      } finally { clearTimeout(timer); }
      const sentAt = new Date().toISOString();
      await blobs.setJSON(`make/${body.receiptId}`, { sentAt, jobId });
      return json({ ok: true, sentAt });
    }
    // Backup read of a receipt already stored.
    if (body.receiptId) {
      if (!ID.test(body.receiptId)) throw new StateError('Receipt not found', 404);
      const found = await blobs.getWithMetadata(body.receiptId, { type: 'arrayBuffer' });
      if (!found) throw new StateError('Receipt not found', 404);
      const bytes = new Uint8Array(found.data), mimeType = found.metadata?.mimeType || '';
      const engine = body.engine === 'cloudflare' ? 'cloudflare' : 'gemini';
      const result = await readWith(engine, { bytes, base64: Buffer.from(bytes).toString('base64'), mimeType });
      if (result.extracted) await blobs.setJSON(`read/${body.receiptId}`, { ...result, readAt: new Date().toISOString() });
      return json({ ok: true, receiptId: body.receiptId, ...result, needsBackup: false });
    }

    const mimeType = String(body.mimeType || '').toLowerCase();
    if (!TYPES[mimeType]) throw new StateError('Upload a photo (JPG, PNG, WEBP) or a PDF of the receipt.');
    const jobId = String(body.jobId || '').slice(0, 120);
    if (!jobId) throw new StateError('Job required');
    const base64 = String(body.data || '').replace(/^data:[^,]*,/, '');
    const bytes = Buffer.from(base64, 'base64');
    if (!bytes.length) throw new StateError('The file was empty.');
    if (bytes.length > MAX_BYTES) throw new StateError('That file is too big. Receipts can be up to 3.5 MB.', 413);
    const id = 'rc-' + createHash('sha256').update(bytes).digest('hex').slice(0, 32);

    const existing = await blobs.getMetadata(id);
    if (existing) {
      const read = await blobs.get(`read/${id}`, { type: 'json' });
      return json({ ok: true, receiptId: id, duplicate: { jobId: existing.metadata?.jobId || '', uploadedAt: existing.metadata?.uploadedAt || '', uploadedBy: existing.metadata?.uploadedBy || '' },
        extracted: read?.extracted || null, engine: read?.engine || '', readError: read ? '' : 'Not read yet', needsBackup: !read });
    }
    await blobs.set(id, bytes, { metadata: { mimeType, jobId, uploadedBy: by.slice(0, 120), uploadedAt: new Date().toISOString(), size: bytes.length } });
    const result = await readWith('gemini', { bytes, base64: bytes.toString('base64'), mimeType });
    if (result.extracted) await blobs.setJSON(`read/${id}`, { ...result, readAt: new Date().toISOString() });
    return json({ ok: true, receiptId: id, ...result, needsBackup: !result.extracted && mimeType !== 'application/pdf', duplicate: null });
  } catch (error) { return errorResponse(error); }
}
