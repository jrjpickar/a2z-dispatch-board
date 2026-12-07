import { db, ensureSchema } from './db.mjs';
import { authorizeWrite, readPayload, json, errorResponse, authorizeRead } from '../../lib/http.mjs';
import { moveRecord, saveState } from '../../lib/store.mjs';
import { sessionFromRequest } from '../../lib/session.mjs';
import { peekPoll, rememberPoll } from '../../lib/poll-cache.mjs';
export default async function handler(request) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    if (request.method === 'POST') await authorizeWrite(request);
    else await authorizeRead(request);
    const sinceOf = () => { const raw = new URL(request.url).searchParams.get('since'); const t = raw ? Date.parse(raw) : NaN; return Number.isFinite(t) ? new Date(t - 5000) : null; };
    if (request.method === 'GET') {
      // Repeat poll with nothing newer: answer from memory, no database wake (lib/poll-cache.mjs).
      const quick = peekPoll('moves', sinceOf());
      if (quick) return json({ states: [], serverTime: quick.serverTime, partial: true });
    }
    const sql = db(); await ensureSchema(sql);
    if (request.method === 'GET') {
      // ?since=<serverTime from the last answer>: only moves changed after it.
      const since = sinceOf();
      const [rows, [{ now }]] = await Promise.all([
        since ? sql`select move_id, data, version, updated_at from logistics_move_state where updated_at > ${since} order by updated_at desc`
              : sql`select move_id, data, version, updated_at from logistics_move_state order by updated_at desc`,
        sql`select now() as now`
      ]);
      const serverTime = new Date(now).toISOString();
      if (since) rememberPoll('moves', { max: rows.length ? new Date(rows[0].updated_at).getTime() : since.getTime(), serverTime });
      return json({ states: rows.map(moveRecord), serverTime, partial: !!since });
    }
    const payload = await readPayload(request);
    // Who closed a move (KPI history).
    if (['complete', 'cancel'].includes(payload.action) && !payload.closedBy) { const session = sessionFromRequest(request); if (session) payload.closedBy = session.name; }
    if (payload.action === 'set_loads' && !payload.truckLoadsBy) { const session = sessionFromRequest(request); if (session) payload.truckLoadsBy = session.name; }
    if (payload.action === 'set_notes' && !payload.notesBy) { const session = sessionFromRequest(request); if (session) payload.notesBy = session.name; }
    return json(await saveState(sql, 'move', payload));
  } catch (error) { return errorResponse(error); }
}
