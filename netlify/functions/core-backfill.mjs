// Copy board state from Netlify Database into the core Supabase database. Senior admins only.
//   POST /api/core-backfill { dryRun?: true, mode?: "missing" | "refresh", tables?: [...] }
// Works before USE_CORE_STATE is switched on (needs CORE_DB_URL and the schema script run).
// Returns { ok, done, remaining, tables: [{ table, source, targetBefore, inserted, targetAfter }] }.
// done:false means it ran out of time: send the same request again, it carries on safely.
import { db, ensureSchema, netlifyDb, coreDb, ensureSchemaFor, coreStateOn } from './db.mjs';
import { json, authorizeWrite, readPayload, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { requireSenior } from '../../lib/session.mjs';
import { logActivity } from '../../lib/activity.mjs';
import { backfill } from '../../lib/backfill.mjs';
import { ensureTable as ensureCrewTextTables } from '../../lib/crew-text.mjs';
import { ensureAckTable } from '../../lib/text-tracker.mjs';
import { createHoldTables } from '../../lib/daily-dispatch.mjs';

export default async function handler(request) {
  try {
    if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
    await authorizeWrite(request);
    const sql = db(); await ensureSchema(sql);
    const session = await requireSenior(request, sql);
    const body = await readPayload(request);
    if (coreStateOn() && body.mode === 'refresh') throw new StateError('Refresh overwrites core rows. Switch USE_CORE_STATE off first (core is already live).', 409);
    const target = coreDb();
    if (!body.dryRun) {
      await ensureSchemaFor(target, true);
      // These crew text tables are created by their own modules on first use, not by ensureSchema.
      // Create them here too so their rows (who was already texted) come across.
      await ensureCrewTextTables(target); await ensureAckTable(target); await createHoldTables(target);
    }
    const result = await backfill(netlifyDb(), target, { tables: Array.isArray(body.tables) ? body.tables.map(String) : undefined, mode: body.mode || 'missing', dryRun: Boolean(body.dryRun), deadlineMs: 15000 });
    if (!body.dryRun) await logActivity(sql, session, 'core_backfill', 'core', { detail: `${result.mode}: ${result.tables.map(t => `${t.table} ${t.inserted}`).join(', ')}${result.done ? '' : ' (not finished)'}` });
    return json(result);
  } catch (error) { return errorResponse(error); }
}
