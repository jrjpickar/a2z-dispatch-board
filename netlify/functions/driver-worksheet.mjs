import { createHash } from 'node:crypto';
import { db, ensureSchema } from './db.mjs';
import { requireEnabledDriver } from '../../lib/driver-access.mjs';
import { driverIdentityFromRequest } from '../../lib/driver-token.mjs';
import { canUseDriverWorksheet } from '../../lib/driver-worksheet.mjs';
import { errorResponse, json, readPayload } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';

const maxReceipt = 3.5 * 1024 * 1024;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const receiptId = /^driver-receipt-[a-f\d]{32}$/;
const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function numeric(value, max, whole = false) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > max || (whole && !Number.isInteger(number))) {
    throw new StateError('A worksheet number is outside the allowed range.');
  }
  return number;
}

function line(row) {
  if (!row || !uuid.test(row.id || '')) throw new StateError('Invalid worksheet row.');
  if (row.action && !['drop_off', 'swap', 'pick_up'].includes(row.action)) throw new StateError('Invalid stop type.');
  return {
    id: row.id, containerType: text(row.containerType, 50), address: text(row.address, 200),
    customer: text(row.customer, 120), action: row.action || '', checkNumber: text(row.checkNumber, 40),
    tons: numeric(row.tons, 100), dumpFee: numeric(row.dumpFee, 100000),
    receiptIds: Array.isArray(row.receiptIds) ? [...new Set(row.receiptIds.filter(id => typeof id === 'string' && receiptId.test(id)))].slice(0, 20) : []
  };
}

function receiptFile(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return ['image/jpeg', 'jpg'];
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['image/png', 'png'];
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return ['application/pdf', 'pdf'];
  throw new StateError('Choose a JPG, PNG, WEBP or PDF receipt.', 415);
}

async function readReceipt(request) {
  if (Number(request.headers.get('content-length')) > maxReceipt) throw new StateError('The receipt is over 3.5 MB.', 413);
  if (!request.body) throw new StateError('Choose a receipt.');
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxReceipt) {
      await reader.cancel();
      throw new StateError('The receipt is over 3.5 MB.', 413);
    }
    chunks.push(value);
  }
  if (!size) throw new StateError('Choose a receipt.');
  return Buffer.concat(chunks);
}

function eventId(flow, identity, ...parts) {
  const hash = createHash('sha256').update(JSON.stringify([identity.driverKey, ...parts])).digest('hex');
  return flow + '-' + hash.slice(0, 32);
}

export async function handleDriverWorksheet(request, dependencies) {
  try {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    const identity = dependencies.identity(request);
    if (!identity) throw new StateError('Sign in again.', 401);
    await dependencies.authorize(identity);

    const url = new URL(request.url);
    const upload = url.searchParams.get('action') === 'receipt';
    const body = upload ? Object.fromEntries(url.searchParams) : await readPayload(request);
    if (!uuid.test(body.worksheetId || '')) throw new StateError('Invalid worksheet ID.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !Number.isFinite(Date.parse(body.date))
      || new Date(body.date).toISOString().slice(0, 10) !== body.date) throw new StateError('Choose a valid date.');
    const common = { worksheetId: body.worksheetId, date: body.date, driverName: identity.name };
    let payload;
    if (upload) {
      if (!uuid.test(body.rowId || '')) throw new StateError('Invalid worksheet row.');
      const bytes = await readReceipt(request);
      const [mimeType, fileExtension] = receiptFile(bytes);
      const id = eventId('driver-receipt', identity, body.worksheetId, body.rowId, createHash('sha256').update(bytes).digest('hex'));
      payload = { ...common, flow: 'driver_receipt', eventId: id, receiptId: id, rowId: body.rowId,
        fileName: `Driver receipt ${body.date} ${id.slice(-8)}.${fileExtension}`, mimeType, fileExtension, file_base64: bytes.toString('base64') };
    } else {
      const signature = text(body.signature, 120);
      if (!signature || !time.test(body.start || '') || !time.test(body.end || '')) throw new StateError('Enter start time, end time and your signature.');
      if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 30) throw new StateError('Enter between 1 and 30 worksheet rows.');
      const rows = body.rows.map(line);
      if (rows.some(row => !row.address && !row.customer && !row.containerType && !row.receiptIds.length)) {
        throw new StateError('Enter a container type, address or customer on each row, or attach a receipt.');
      }
      const break1 = numeric(body.break1, 1440, true) ?? 0;
      const break2 = numeric(body.break2, 1440, true) ?? 0;
      const lunch = numeric(body.lunch, 1440, true) ?? 0;
      const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
      const workedMinutes = (minutes(body.end) - minutes(body.start) + 1440) % 1440 - break1 - break2 - lunch;
      if (workedMinutes <= 0) throw new StateError('Check the shift times and break minutes.');
      payload = { ...common, flow: 'driver_worksheet', eventId: eventId('driver-worksheet', identity, body.worksheetId),
        signature, start: body.start, end: body.end, break1, break2, lunch, workedMinutes, rows };
    }
    await dependencies.deliver(payload);
    return json({ ok: true, eventId: payload.eventId });
  } catch (error) { return errorResponse(error); }
}

async function deliver(payload) {
  const webhook = process.env.DRIVER_WORKSHEET_WEBHOOK_URL;
  if (!webhook) throw new StateError('Driver worksheet delivery has not been configured.', 503);
  try {
    const response = await fetch(webhook, {
      method: 'POST', signal: AbortSignal.timeout(9000),
      headers: { 'Content-Type': 'application/json', ...(process.env.MAKE_API_KEY ? { 'x-make-apikey': process.env.MAKE_API_KEY } : {}) },
      body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error('Make rejected the submission');
  } catch {
    throw new StateError('Make did not confirm delivery. Please retry.', 502);
  }
}

export default request => handleDriverWorksheet(request, {
  identity: driverIdentityFromRequest,
  async authorize(identity) {
    const sql = db();
    await ensureSchema(sql);
    await requireEnabledDriver(sql, identity);
    if (!await canUseDriverWorksheet(sql, identity)) throw new StateError('Only drivers can submit a worksheet.', 403);
  },
  deliver
});
