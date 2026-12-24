// Driver day logs for the board, Completed > Driver logs (lib/driver-day-logs.mjs).
//   GET  /api/driver-day-logs?q=&day=&show=all|sent|unsent&offset=   the list (signed-in board user; no fees or receipts for viewers)
//   GET  /api/driver-day-logs?receipt=<id>                           one receipt file (not viewers)
//   POST /api/driver-day-logs { worksheetId, day }                   post to Slack again (not viewers)
import { db, ensureSchema } from './db.mjs';
import { authorizeWrite, errorResponse, json, readPayload } from '../../lib/http.mjs';
import { profileType, requireSession } from '../../lib/session.mjs';
import { StateError } from '../../lib/state.mjs';
import { driverLogSlack, listDriverLogs, postDriverLog, readReceipt, receiptStore } from '../../lib/driver-day-logs.mjs';

export const seesMoney = async (sql, session) => !['viewer', 'blocked', null].includes(await profileType(sql, session));

export async function handleDriverDayLogs(request, { sql, store, slack, session, money, write }) {
  try {
    const params = new URL(request.url).searchParams;
    if (request.method === 'GET' && params.has('receipt')) {
      if (!await money(await session(request))) throw new StateError('View only: your profile cannot open receipts.', 403);
      const { data, mimeType, fileName } = await readReceipt(sql, await store(), params.get('receipt').slice(0, 100));
      return new Response(data, { headers: { 'content-type': mimeType, 'cache-control': 'private, max-age=3600',
        'content-disposition': `inline; filename="${fileName.replace(/[^\w .-]/g, '')}"`, 'x-content-type-options': 'nosniff' } });
    }
    if (request.method === 'GET') {
      const who = await session(request);
      return json(await listDriverLogs(sql, slack, { q: params.get('q') || '', day: params.get('day') || '', show: params.get('show') || 'all',
        offset: Number(params.get('offset')), money: await money(who) }));
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    await write(request);
    const body = await readPayload(request);
    if (typeof body.worksheetId !== 'string' || typeof body.day !== 'string') throw new StateError('Pick a driver log.');
    if (!slack.enabled) throw new StateError('Slack is not set up for driver logs. ' + slack.reason, 503);
    const [row] = await sql`select worker_key, day, sent_at from driver_worksheet_days where worksheet_id = ${body.worksheetId} and day = ${body.day}`;
    if (!row) throw new StateError('Driver log not found.', 404);
    if (!row.sent_at) throw new StateError('The driver has not sent this log yet.', 409);
    const result = await postDriverLog({ sql, store: await store(), slack, workerKey: row.worker_key, day: row.day });
    if (result.state === 'failed') throw new StateError(result.reason, 502);
    return json({ ok: true, ...result });
  } catch (error) { return errorResponse(error); }
}

export default async function handler(request) {
  try {
    const sql = db(); await ensureSchema(sql);
    return await handleDriverDayLogs(request, { sql, store: receiptStore, slack: driverLogSlack(), session: requireSession,
      money: who => seesMoney(sql, who), write: authorizeWrite });
  } catch (error) { return errorResponse(error); }
}
