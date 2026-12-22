// Dispatch board > Jobs Scheduled > Time Clock (read only).
//   GET /api/time-clock?day=YYYY-MM-DD        (signed-in board user)
//   GET /api/time-clock?signature=<shiftId>   the clock out signature (PNG)
// Every field app shift clocked in on that Pacific day, plus anyone still on the
// clock from an earlier day, with their clock in / live / clock out locations,
// the location trail for the map, the work summary, and each job's map pin.
// `drivers` (by workerKey) has each driver's routes and worksheet for the day.
import { db, ensureSchema } from './db.mjs';
import { json, errorResponse, readPayload, authorizeWrite } from '../../lib/http.mjs';
import { requireSession, requireAdmin } from '../../lib/session.mjs';
import { StateError } from '../../lib/state.mjs';
import { clockRules, pacificDay } from '../../lib/field-clock.mjs';

import { editClock, clockRevision } from '../../lib/time-clock-admin.mjs';

import { loadDriverDays } from '../../lib/time-clock-routes.mjs';
import { isDriverRouteShift } from '../../lib/driver-worksheet.mjs';
import { workerClockState } from '../../lib/field-clock-state.mjs';
import { identityKeys } from '../../lib/driver-token.mjs';

const asJson = v => typeof v === 'string' ? JSON.parse(v) : v;
const loc = p => p ? { at: p.at, lat: p.lat, lng: p.lng, acc: p.acc ?? null, dist: p.dist ?? null, status: p.status || 'unknown', auto: !!p.autoClosed } : null;
const dayShift = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };

export default async function handler(request, context) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
    await requireSession(request);
    if (request.method === 'POST') {
      await authorizeWrite(request);
      const sql = db(); await ensureSchema(sql);
      const session = await requireAdmin(request, sql);
      return json(await editClock(sql, session, await readPayload(request), context));
    }
    const url = new URL(request.url);
    if (url.searchParams.has('worker')) {
      const sql = db(); await ensureSchema(sql);
      const { keys } = await identityKeys(sql, { driverKey: (url.searchParams.get('worker') || '').slice(0, 200), name: (url.searchParams.get('name') || '').slice(0, 100), phone: (url.searchParams.get('phone') || '').slice(0, 40) });
      return json({ at: new Date().toISOString(), workerState: await workerClockState(sql, keys) });
    }
    const sigId = url.searchParams.get('signature');
    if (sigId) {
      const sql = db(); await ensureSchema(sql);
      const [row] = await sql`select signature from field_shifts where id = ${String(sigId).slice(0, 200)}`;
      if (!row?.signature) throw new StateError('No signature on that shift', 404);
      return new Response(Buffer.from(row.signature, 'base64'), { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' } });
    }
    const day = url.searchParams.get('day') || pacificDay();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new StateError('day must be YYYY-MM-DD');
    const sql = db(); await ensureSchema(sql);
    // A day either side covers the Pacific offset; the exact day is checked below.
    const rows = await sql`select id, worker_key, worker_name, worker_phone, job_id, job_address, client_name, job_scope, clock_in, clock_out, last_loc, trail, summary, (signature is not null) as has_signature, created_at, updated_at from field_shifts
      where ((clock_in->>'at')::timestamptz >= ${dayShift(day, -1) + 'T00:00:00Z'} and (clock_in->>'at')::timestamptz < ${dayShift(day, 2) + 'T00:00:00Z'}) or clock_out is null
      order by created_at`;
    const today = pacificDay();
    const dayRows = rows.map(r => ({ ...r, clock_in: asJson(r.clock_in), clock_out: asJson(r.clock_out), last_loc: asJson(r.last_loc), trail: asJson(r.trail) || [], summary: asJson(r.summary) }))
      .filter(r => pacificDay(r.clock_in.at) === day || (!r.clock_out && day === today));
    const routeIds = dayRows.filter(r => isDriverRouteShift(r.job_id)).map(r => r.id);
    const photos = new Map(routeIds.length ? (await sql`select shift_id, uploaded_at, archived_at from truck_mileage_photos where shift_id = any(${routeIds})`).map(p => [p.shift_id, { at: p.uploaded_at, archived: !!p.archived_at }]) : []);
    const shifts = dayRows.map(r => ({
        id: r.id, revision: clockRevision(r), workerKey: r.worker_key, jobId: r.job_id, jobAddress: r.job_address, clientName: r.client_name,
        workerName: r.worker_name, workerPhone: r.worker_phone,
        clockIn: loc(r.clock_in), clockOut: loc(r.clock_out), last: loc(r.last_loc || r.clock_in),
        ...(isDriverRouteShift(r.job_id) ? { mileagePhoto: photos.get(r.id) || null } : {}), // routes only
        trail: r.trail.filter(p => Number.isFinite(p.lat)).map(p => ({ at: p.at, lat: p.lat, lng: p.lng, status: p.status })),
        summary: r.summary ? { work: r.summary.work || '', notes: r.summary.notes || '', lang: r.summary.lang || '',
          breaksCertified: typeof r.summary.breaksCertified === 'boolean' ? r.summary.breaksCertified : null, breaksNote: r.summary.breaksNote || '',
          locationConsent: r.summary.locationConsent === true, overtime: r.summary.overtime === true, overtimeAuthorizedBy: r.summary.overtimeAuthorizedBy || '', signedAt: r.has_signature ? r.summary.at || '' : '', hasSignature: !!r.has_signature, auto: !!r.summary.auto, manual: !!r.summary.manual } : null
      }));
    // Extra detail only: a problem here must not hide the punches, and must not read as "no routes".
    let drivers = {}, routesError = false;
    try { drivers = await loadDriverDays(sql, dayRows, day); }
    catch (error) { routesError = true; console.error('Time Clock routes failed:', error?.message); }
    const audit = shifts.length ? await sql`select shift_id, actor_name, reason, operation, before_data, after_data, at from time_clock_audit where shift_id = any(${shifts.map(s => s.id)}) order by at desc limit 500` : [];
    const jobIds = [...new Set(shifts.map(s => s.jobId))];
    const pins = jobIds.length ? await sql`select job_id, lat, lng from job_geocode where job_id = any(${jobIds}) and lat is not null` : [];
    return json({ day, today, rules: clockRules(), pingMinutes: 15, shifts, drivers, routesError, audit, pins: Object.fromEntries(pins.map(p => [p.job_id, { lat: Number(p.lat), lng: Number(p.lng) }])) });
  } catch (error) { return errorResponse(error); }
}
