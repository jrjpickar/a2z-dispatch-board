import { createHash } from 'node:crypto';
import { db, ensureSchema } from './db.mjs';
import { requireEnabledDriver } from '../../lib/driver-access.mjs';
import { driverIdentityFromRequest, identityKeys } from '../../lib/driver-token.mjs';
import { canUseDriverWorksheet, driverRoutePrefix, isDriverRouteShift, summarizeDay, worksheetDay, worksheetEditDays } from '../../lib/driver-worksheet.mjs';
import { driverLogSlack, postDriverLog, receiptStore, saveReceipt } from '../../lib/driver-day-logs.mjs';
import { errorResponse, json, readPayload } from '../../lib/http.mjs';
import { pacificDay } from '../../lib/field-clock.mjs';
import { StateError } from '../../lib/state.mjs';

const maxReceipt = 3.5 * 1024 * 1024;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const receiptId = /^driver-receipt-[a-f\d]{32}$/;
const paymentMethods = new Set(['cash', 'check', 'card', 'account', 'other']);
const asJson = value => typeof value === 'string' ? JSON.parse(value) : value;
const dayOffset = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function numeric(value, max, whole = false) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > max || (whole && !Number.isInteger(number))) {
    throw new StateError('A worksheet number is outside the allowed range.');
  }
  return number;
}

function line(row, draft = false) {
  if (!row || !uuid.test(row.id || '')) throw new StateError('Invalid worksheet row.');
  if (row.action && !['drop_off', 'swap', 'pick_up'].includes(row.action)) throw new StateError('Invalid stop type.');
  const dumpFee = numeric(row.dumpFee, 100000);
  const paymentMethod = row.paymentMethod || '';
  if ((paymentMethod && !paymentMethods.has(paymentMethod)) || (!draft && dumpFee > 0 && !paymentMethod)) {
    throw new StateError('Choose a payment method for each dump fee.');
  }
  const out = {
    id: row.id, containerType: text(row.containerType, 50), address: text(row.address, 200),
    customer: text(row.customer, 120), action: row.action || '', checkNumber: text(row.checkNumber, 40),
    tons: numeric(row.tons, 100), dumpFee, paymentMethod,
    receiptIds: Array.isArray(row.receiptIds) ? [...new Set(row.receiptIds.filter(id => typeof id === 'string' && receiptId.test(id)))].slice(0, 20) : []
  };
  // A trip dispatch never scheduled, logged by hand. Only set when true, so other rows keep their content hash.
  if (row.unscheduled === true) {
    out.unscheduled = true;
    if (!draft && !out.address) throw new StateError('Enter the address for each unscheduled trip.');
  }
  // Drafts keep the typed text (so the form refills exactly) and whether the stop was marked complete.
  if (draft) return { ...out, tons: typeof row.tons === 'string' ? row.tons.slice(0, 20) : '', dumpFee: typeof row.dumpFee === 'string' ? row.dumpFee.slice(0, 20) : '', completed: row.completed === true };
  return out;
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

const dayView = (day, today, record, summary) => ({
  day, today, worksheetId: record?.worksheet_id || null, rows: record?.rows || [], savedAt: record?.saved_at || null,
  sentAt: record?.sent_at || null, sentVersion: record?.sent_count || 0, sentEventId: record?.sent_event_id || null, ...summary
});

export async function handleDriverWorksheet(request, dependencies) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    const identity = dependencies.identity(request);
    if (!identity) throw new StateError('Sign in again.', 401);
    await dependencies.authorize(identity);
    const today = dependencies.today?.() || pacificDay();
    const url = new URL(request.url);

    if (request.method === 'GET') {
      const day = worksheetDay(url.searchParams.get('day'), today);
      if (!day) throw new StateError('Pick a day from the last ' + worksheetEditDays + ' days.');
      const [record, shifts] = await Promise.all([dependencies.loadDay(identity, day), dependencies.dayShifts(identity, day)]);
      return json(dayView(day, today, record, summarizeDay(shifts)));
    }

    const upload = url.searchParams.get('action') === 'receipt';
    const body = upload ? Object.fromEntries(url.searchParams) : await readPayload(request);
    if (!uuid.test(body.worksheetId || '')) throw new StateError('Invalid worksheet ID.');

    // The day comes from the request, or (older app versions) from the shift they name.
    let dayValue = body.day;
    if (!dayValue && body.shiftId !== undefined) {
      if (typeof body.shiftId !== 'string' || !/^shift-[A-Za-z0-9_-]{8,100}$/.test(body.shiftId)) throw new StateError('Clock in to a route first.');
      const shift = await dependencies.shift(identity, body.shiftId);
      if (!shift || !isDriverRouteShift(shift.job_id)) throw new StateError('Driver shift not found.', 404);
      dayValue = pacificDay(shift.clock_in.at);
    }
    if (!dayValue) throw new StateError('Clock in to a route first.');
    const day = worksheetDay(dayValue, today);
    if (!day) throw new StateError('This worksheet is older than ' + worksheetEditDays + ' days and can no longer be changed.', 409);
    const [record, shifts] = await Promise.all([dependencies.loadDay(identity, day), dependencies.dayShifts(identity, day)]);
    const summary = summarizeDay(shifts);
    // Unscheduled trips need no route shift. A saved day can always be saved again (for example, to remove the trip).
    const scheduled = summary.shifts.length > 0;
    const isUnscheduled = row => row?.unscheduled === true;
    if (!scheduled && !(upload ? body.unscheduled === '1'
      : Array.isArray(body.rows) && (body.rows.some(isUnscheduled) || (body.action === 'save' && record)))) {
      throw new StateError('Driver shift not found.', 404);
    }
    if (record?.worksheet_id && record.worksheet_id !== body.worksheetId) {
      throw new StateError('This day\'s worksheet was changed on another device. Refresh to load it.', 409);
    }
    const first = summary.shifts[0];
    const common = { worksheetId: body.worksheetId, day, shiftId: first?.id || null, routeId: first?.routeId || null,
      opportunityId: summary.shifts.find(shift => shift.opportunityId)?.opportunityId || null, date: day, driverName: identity.name };

    if (upload) {
      if (!uuid.test(body.rowId || '')) throw new StateError('Invalid worksheet row.');
      const bytes = await readReceipt(request);
      const [mimeType, fileExtension] = receiptFile(bytes);
      const id = eventId('driver-receipt', identity, body.worksheetId, body.rowId, createHash('sha256').update(bytes).digest('hex'));
      const payload = { ...common, flow: 'driver_receipt', eventId: id, receiptId: id, rowId: body.rowId,
        fileName: `Driver receipt ${day} ${id.slice(-8)}.${fileExtension}`, mimeType, fileExtension, file_base64: bytes.toString('base64') };
      // Our copy first: the receipt is safe even if Make is down.
      await dependencies.storeReceipt?.({ id, workerKey: identity.driverKey, day, worksheetId: body.worksheetId, rowId: body.rowId, fileName: payload.fileName, mimeType, bytes });
      await dependencies.deliver(payload);
      if (!record) await dependencies.saveDay(identity, day, { worksheet_id: body.worksheetId, rows: [] });
      return json({ ok: true, eventId: payload.eventId });
    }

    if (!Array.isArray(body.rows) || body.rows.length > 30) throw new StateError('Enter between 1 and 30 worksheet rows.');

    if (body.action === 'save') {
      const rows = body.rows.map(row => line(row, true));
      const saved = await dependencies.saveDay(identity, day, { worksheet_id: body.worksheetId, rows });
      return json({ ok: true, savedAt: saved?.saved_at || new Date().toISOString() });
    }

    if (!scheduled && !body.rows.every(isUnscheduled)) throw new StateError('Clock in to a route first, or log the stop as an unscheduled trip.', 409);
    if (scheduled && !summary.ready) throw new StateError('Clock out and sign off every route today before sending the worksheet.', 409);
    if (!body.rows.length) throw new StateError('Enter between 1 and 30 worksheet rows.');
    const rows = body.rows.map(row => line(row));
    if (rows.some(row => !row.address && !row.customer && !row.containerType && !row.receiptIds.length)) {
      throw new StateError('Enter a container type, address or customer on each row, or attach a receipt.');
    }
    // Same content sends the same event (a retry); an edited worksheet is a new version of the same worksheetId.
    const contentHash = createHash('sha256').update(JSON.stringify([summary.shifts, rows])).digest('hex');
    const version = record?.sent_hash === contentHash ? record.sent_count : (record?.sent_count || 0) + 1;
    const payload = { ...common, flow: 'driver_worksheet', eventId: eventId('driver-worksheet', identity, day, contentHash),
      version, edited: version > 1, clockInAt: summary.clockInAt, clockOutAt: summary.clockOutAt,
      workedMinutes: scheduled ? summary.workedMinutes : null, // no route clocked: unknown, not zero
      shifts: summary.shifts.map(({ id, routeId, opportunityId, clockInAt, clockOutAt }) => ({ id, routeId, opportunityId, clockInAt, clockOutAt })),
      routeIds: [...new Set(summary.shifts.map(shift => shift.routeId))], rows };
    await dependencies.deliver(payload);
    const draftRows = body.rows.map(row => line(row, true));
    const sentAt = new Date().toISOString();
    await dependencies.saveDay(identity, day, { worksheet_id: body.worksheetId, rows: draftRows,
      sent_at: sentAt, sent_hash: contentHash, sent_count: version, sent_event_id: payload.eventId,
      sent_log: { clockInAt: payload.clockInAt, clockOutAt: payload.clockOutAt, workedMinutes: payload.workedMinutes, shifts: payload.shifts, rows } });
    dependencies.afterSend?.(identity, day);
    return json({ ok: true, eventId: payload.eventId, version, sentAt });
  } catch (error) { return errorResponse(error); }
}

async function deliver(payload) {
  const webhook = process.env.DRIVER_WORKSHEET_WEBHOOK_URL;
  if (!webhook) return; // Make is optional: the log and its receipts are kept on our server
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

// The database reads and writes, separate so tests can run them on a real (PGlite) database.
export const sqlDependencies = getSql => ({
  async shift(identity, shiftId) {
    const sql = getSql();
    const { keys } = await identityKeys(sql, identity);
    const [row] = await sql`select shift.id, shift.job_id, shift.clock_in, shift.clock_out, coalesce(shift.signature, '') <> '' as signed,
        coalesce(nullif(btrim(move.data->>'sourceOpportunityId'), ''), nullif(btrim(move.data->>'opportunityId'), '')) as opportunity_id
      from field_shifts shift
      left join logistics_move_state move on move.move_id = substring(shift.job_id from ${driverRoutePrefix.length + 1}::int)
      where shift.id = ${shiftId} and shift.worker_key = any(${keys})`;
    return row;
  },
  async dayShifts(identity, day) {
    const sql = getSql();
    const { keys } = await identityKeys(sql, identity);
    const rows = await sql`select shift.id, shift.job_id, shift.clock_in, shift.clock_out, shift.summary, coalesce(shift.signature, '') <> '' as signed,
        coalesce(nullif(btrim(move.data->>'sourceOpportunityId'), ''), nullif(btrim(move.data->>'opportunityId'), '')) as opportunity_id
      from field_shifts shift
      left join logistics_move_state move on move.move_id = substring(shift.job_id from ${driverRoutePrefix.length + 1}::int)
      where shift.worker_key = any(${keys}) and shift.job_id like ${driverRoutePrefix + '%'}
        and (shift.clock_in->>'at')::timestamptz >= ${dayOffset(day, -1) + 'T00:00:00Z'}::timestamptz
        and (shift.clock_in->>'at')::timestamptz < ${dayOffset(day, 2) + 'T00:00:00Z'}::timestamptz`;
    return rows.map(row => ({ ...row, clock_in: asJson(row.clock_in), clock_out: asJson(row.clock_out), summary: asJson(row.summary) }))
      .filter(row => pacificDay(row.clock_in.at) === day);
  },
  async loadDay(identity, day) {
    const [row] = await getSql()`select worksheet_id, rows, saved_at, sent_at, sent_hash, sent_count, sent_event_id
      from driver_worksheet_days where worker_key = ${identity.driverKey} and day = ${day}`;
    return row ? { ...row, rows: asJson(row.rows) || [] } : null;
  },
  async saveDay(identity, day, patch) {
    const sql = getSql();
    const [row] = await sql`insert into driver_worksheet_days (worker_key, day, driver_name, worksheet_id, rows, saved_at)
      values (${identity.driverKey}, ${day}, ${identity.name || ''}, ${patch.worksheet_id}, ${sql.json(patch.rows)}, now())
      on conflict (worker_key, day) do update set driver_name = excluded.driver_name, worksheet_id = excluded.worksheet_id,
        rows = case when ${patch.rows.length > 0 || patch.sent_hash !== undefined}::boolean then excluded.rows else driver_worksheet_days.rows end,
        saved_at = now(),
        sent_at = coalesce(${patch.sent_at || null}::timestamptz, driver_worksheet_days.sent_at),
        sent_hash = coalesce(${patch.sent_hash || null}, driver_worksheet_days.sent_hash),
        sent_count = coalesce(${patch.sent_count ?? null}::int, driver_worksheet_days.sent_count),
        sent_event_id = coalesce(${patch.sent_event_id || null}, driver_worksheet_days.sent_event_id),
        sent_log = coalesce(${patch.sent_log ? sql.json(patch.sent_log) : null}::jsonb, driver_worksheet_days.sent_log)
      returning saved_at`;
    return row;
  },
});

export default (request, context) => handleDriverWorksheet(request, {
  identity: driverIdentityFromRequest,
  async authorize(identity) {
    const sql = db();
    await ensureSchema(sql);
    await requireEnabledDriver(sql, identity);
    if (!await canUseDriverWorksheet(sql, identity)) throw new StateError('Only drivers can submit a worksheet.', 403);
  },
  ...sqlDependencies(db),
  storeReceipt: async receipt => saveReceipt(db(), await receiptStore(), receipt),
  // Slack runs after the driver has their answer. A failed post is shown, with Retry, under Completed > Driver logs.
  afterSend(identity, day) {
    const run = (async () => postDriverLog({ sql: db(), store: await receiptStore(), slack: driverLogSlack(), workerKey: identity.driverKey, day }))()
      .catch(error => console.error('Driver log Slack post failed', error?.message));
    context?.waitUntil?.(run);
  },
  deliver
});
