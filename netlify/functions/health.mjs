import { db, ensureSchema } from './db.mjs';
import { requireSenior, sessionFromRequest, isBootstrapAdmin, trustedForAdmin } from '../../lib/session.mjs';
import { json, errorResponse, authorizeWrite, readPayload } from '../../lib/http.mjs';
import { CHECKS, DEFAULT_CHECKS, runCheck } from '../../lib/health.mjs';
import { StateError } from '../../lib/state.mjs';
export default async function handler(request) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({error: 'Method not allowed'}, 405);
    // Verify senior rights before touching diagnostic data or initializing schema.
    const identity = sessionFromRequest(request);
    if (!identity) throw new StateError('Sign in to the dashboard first.', 401);
    if (!isBootstrapAdmin(identity) || !trustedForAdmin(identity)) throw new StateError('Only a trusted senior admin can use Health.', 403);
    await requireSenior(request, null);
    let ids = DEFAULT_CHECKS;
    if (request.method === 'POST') {
      await authorizeWrite(request);
      const body = await readPayload(request);
      if (!Array.isArray(body.checks) || !body.checks.length || body.checks.length > CHECKS.length || body.checks.some(id => !CHECKS.some(c => c.id === id))) throw new StateError('Select valid health checks.');
      ids = [...new Set(body.checks)];
    }
    const checks = [];
    let sql;
    try { sql = db(); await ensureSchema(sql); } catch { return json({ at: new Date().toISOString(), catalog: CHECKS, checks: ids.map(id => ({ ...CHECKS.find(c => c.id === id), status: id === 'database' || id === 'schema' ? 'fail' : 'skipped', detail: 'Database unavailable or schema initialization failed. Check Netlify database connection, permissions and function logs. This check could not run.' })) }); }
    for (const id of ids) {
      const def = CHECKS.find(c => c.id === id), start = Date.now();
      try { checks.push({ ...def, ...await runCheck(id, sql), ms: Date.now() - start }); }
      catch { checks.push({ ...def, status: 'fail', detail: `${def.help} Check Netlify function logs for the underlying error. Credentials and raw provider errors are hidden.`, ms: Date.now() - start }); }
    }
    return json({ at: new Date().toISOString(), catalog: CHECKS, checks });
  } catch (error) { return errorResponse(error); }
}
