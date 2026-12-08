// Read-only feed for the field app: logistics routes assigned to the signed-in
// driver, and labor jobs the signed-in worker is on the crew for (with just
// their coworkers' names, not full contact detail). Only the fields someone
// on the road/job site needs leave this endpoint -- no monetary values,
// pipeline IDs, or other dispatcher-only data.
import { db, ensureSchema } from './db.mjs';
import { moveRecord, jobRecord } from '../../lib/store.mjs';
import { touchSeen } from '../../lib/field-signins.mjs';
import { driverIdentityFromRequest, matchesDriver, matchesWorker, isSameIdentity, normalizePhone } from '../../lib/driver-token.mjs';

const looseName = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
import { canUseDriverWorksheet } from '../../lib/driver-worksheet.mjs';
import { requireEnabledDriver } from '../../lib/driver-access.mjs';
import { json, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';

// Older moves saved before stops existed only have a single destination.
// Present that as a one-stop route so the field app never shows an empty list.
function stopsFor(move) {
  if (Array.isArray(move.stops) && move.stops.length) return move.stops;
  const address = move.destinationAddress || move.deliveryAddress || move.jobAddress || '';
  if (!address) return [];
  return [{ id: 'legacy', type: 'delivery', address, scheduledDate: '', scheduledTime: '', notes: '', completedAt: '', completedBy: '' }];
}

function driverRoute(m) {
  return {
    moveId: m.moveId,
    status: m.status || '',
    equipment: m.equipment || '',
    movementType: m.movementType || '',
    clientName: m.clientName || '',
    scheduledDate: m.scheduledDate || m.reportDate || m.requestedDate || '',
    scheduledTime: m.scheduledTime || m.reportTime || m.requestedTime || '',
    scheduledEndDate: m.reportEndDate || '',
    scheduledEndTime: m.reportEndTime || '',
    notes: m.notes || m.scopeOfWork || '',
    assetName: m.assetName || (Array.isArray(m.assets) ? m.assets.map(a => a.assetName).filter(Boolean).join(', ') : ''),
    version: m.version,
    stops: stopsFor(m)
  };
}

function workerJob(j, identity) {
  const crew = Array.isArray(j.crew) ? j.crew : [];
  return {
    jobId: j.jobId,
    jobAddress: j.jobAddress || '',
    clientName: j.clientName || '',
    scopeOfWork: j.scopeOfWork || '',
    reportDate: j.reportDate || '',
    reportTime: j.reportTime || '',
    reportEndDate: j.reportEndDate || '',
    reportEndTime: j.reportEndTime || '',
    nightWork: j.nightWork === true || j.nightWork === 'true',
    crew: crew.filter(w => w.name).map(w => ({ name: w.name, isYou: isSameIdentity(w, identity) })),
    // Logistics assets dispatch gave this worker for the job (Labor board crew chip).
    myAssets: (Array.isArray(j.workerAssets) ? j.workerAssets : [])
      .filter(a => isSameIdentity({ name: a.workerName, phone: a.workerPhone }, identity))
      .map(a => a.assetName || a.assetId).filter(Boolean)
  };
}

export default async function handler(request) {
  try {
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    const identity = driverIdentityFromRequest(request);
    if (!identity) throw new StateError('Sign in again', 401);
    const sql = db(); await ensureSchema(sql);
    await requireEnabledDriver(sql, identity); // a revoked worker is refused now, not when the token expires
    // The database does the first cut, so a phone open no longer downloads and parses every
    // job and move ever saved. The SQL match is deliberately a little loose (phone by its last
    // 10 digits, name by its letters and digits only, so accents and spacing never hide a job);
    // matchesWorker / matchesDriver below are still the exact test, so the result is the same
    // as before. A worker whose name has no plain letters or digits skips the cut and gets the
    // old full scan.
    const phone10 = normalizePhone(identity.phone);
    const nameKey = looseName(identity.name);
    const fullScan = !nameKey && !!String(identity.name || '').trim(); // a name the loose match cannot use
    const [moveRows, jobRows, canLogWorksheet] = await Promise.all([
      sql`select * from logistics_move_state
        where coalesce(data->'active', 'true'::jsonb) <> 'false'::jsonb
          and coalesce(data->>'status', '') !~ 'complete|cancel'
          and (${fullScan} = true
            or (${phone10} <> '' and right(regexp_replace(coalesce(data->>'driverPhone', ''), '\\D', '', 'g'), 10) = ${phone10})
            or (${nameKey} <> '' and regexp_replace(lower(coalesce(data->>'driverName', '')), '[^a-z0-9]', '', 'g') = ${nameKey}))
        order by updated_at desc`,
      sql`select * from job_shared_state
        where active is not false
          and (${fullScan} = true or exists (
            select 1 from jsonb_array_elements(case when jsonb_typeof(data->'crew') = 'array' then data->'crew' else '[]'::jsonb end) w
            where (${phone10} <> '' and right(regexp_replace(coalesce(w->>'phone', ''), '\\D', '', 'g'), 10) = ${phone10})
               or (${nameKey} <> '' and regexp_replace(lower(coalesce(w->>'name', '')), '[^a-z0-9]', '', 'g') = ${nameKey})))
        order by updated_at desc`,
      canUseDriverWorksheet(sql, identity),
      touchSeen(sql, identity.driverKey) // "Last opened" on Admin > Field App Access
    ]);
    const routes = moveRows.map(moveRecord)
      .filter(m => m.active !== false && !/complete|cancel/.test(m.status || '') && matchesDriver(m, identity))
      .map(driverRoute);
    const jobs = jobRows.map(jobRecord)
      .filter(j => j.active !== false && matchesWorker(j, identity))
      .map(j => workerJob(j, identity));
    return json({ name: identity.name, routes, jobs, canLogWorksheet }, 200, { 'cache-control': 'no-store' });
  } catch (error) { return errorResponse(error); }
}
