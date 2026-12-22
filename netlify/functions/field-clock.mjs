// Field app clock in / clock out with location (lib/field-clock.mjs).
//   GET  /api/field-clock                     the signed-in worker's open shift and today's shifts
//   POST /api/field-clock { op: "clockIn",  jobId, requestId, location: { lat, lng, acc }, lang }
//        A driver route also needs a mileage photo first: POST /api/truck-mileage, same requestId.
//   POST /api/field-clock { op: "clockOut", requestId, location, work, notes, lang }
//   POST /api/field-clock { op: "ping", location }   live location while on the clock (no Make run)
// Uses the field app's sign-in token (Authorization: Bearer), like driver-stop-action.
// Clock in / clock out each queue one run to the clock webhook in Make, sent in the
// background so the worker never waits on Make. A run Make doesn't confirm shows
// under Admin > Make / GHL problems with Retry, like every other webhook.
import { db, ensureSchema } from './db.mjs';
import { json, readPayload, errorResponse } from '../../lib/http.mjs';
import { driverIdentityFromRequest, matchesWorker, identityKeys, normalizePhone } from '../../lib/driver-token.mjs';
import { jobRecord, moveRecord } from '../../lib/store.mjs';
import { StateError } from '../../lib/state.mjs';
import { requireEnabledDriver } from '../../lib/driver-access.mjs';
import { canUseDriverWorksheet, driverRoutePrefix, isDriverRouteShift, routeClockJob } from '../../lib/driver-worksheet.mjs';
import { requireMileagePhoto } from '../../lib/truck-mileage.mjs';
import { sendClockRun, autoClose } from '../../lib/clock-runs.mjs';
import { AUTO_CLOSE_MS, clockRules, cleanReading, judge, jobPin, cachedPin, jobIsToday, cleanSummary, cleanSignature, clockPayload, resolveJobAddress, shiftView, pacificDay, hoursBetween, PING_MIN_MS, TRAIL_MAX } from '../../lib/field-clock.mjs';

import { workerClockState as state } from '../../lib/field-clock-state.mjs';

const asJson = v => typeof v === 'string' ? JSON.parse(v) : v;
const fail = e => { throw Object.assign(new StateError(e.message, e.status || 400), e.code ? { code: e.code } : {}); };
// `keys` = every worker_key this person's shifts may be saved under (see identityKeys), so
// signing in by phone or by name always shows the same open shift.
async function openShifts(sql, keys) {
  return sql`select * from field_shifts where worker_key = any(${keys}) and clock_out is null order by created_at desc`;
}
async function openShift(sql, keys) { return (await openShifts(sql, keys))[0] || null; }
export default async function handler(request, context) {
  try {
    const identity = driverIdentityFromRequest(request);
    if (!identity) throw new StateError('Sign in again', 401);
    const sql = db(); await ensureSchema(sql);
    await requireEnabledDriver(sql, identity); // a revoked worker is refused now, not when the token expires
    const { keys, canonical: workerKey, phone: workerPhone } = await identityKeys(sql, identity);
    if (request.method === 'GET') return json(await state(sql, keys));
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    const body = await readPayload(request);
    const op = String(body.op || '');
    const rules = clockRules();

    if (op === 'ping') {
      const open = await openShift(sql, keys);
      if (!open) return json({ ok: true, open: null });
      let reading; try { reading = cleanReading(body.location, rules); } catch { return json({ ok: true, skipped: true }); }
      const last = asJson(open.last_loc);
      if (last?.at && Date.now() - Date.parse(last.at) < PING_MIN_MS) return json({ ok: true, skipped: true });
      const pin = await jobPin(sql, open.job_id, open.job_address);
      const at = new Date().toISOString();
      const loc = { at, ...judge(reading, pin, rules) };
      const trail = [...(asJson(open.trail) || []), { at, lat: loc.lat, lng: loc.lng, status: loc.status, dist: loc.dist }].slice(-TRAIL_MAX);
      await sql`update field_shifts set last_loc = ${sql.json(loc)}, trail = ${sql.json(trail)}, updated_at = now() where id = ${open.id} and clock_out is null`;
      return json({ ok: true, lastAt: at });
    }

    const requestId = String(body.requestId || '');
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) throw new StateError('A unique requestId is required', 428);

    if (op === 'clockIn') {
      const jobId = String(body.jobId || '').trim();
      if (!jobId) throw new StateError('Pick the job to clock in to');
      const shiftId = `shift-${requestId}`;
      const [already] = await sql`select * from field_shifts where id = ${shiftId}`;
      if (already && !keys.includes(already.worker_key)) throw new StateError('Request ID already used.', 409);
      if (already) { // a retry after no signal: same answer the first tap would have got
        const cin = asJson(already.clock_in);
        return json({ ok: true, replayed: true, clockIn: { at: cin.at, status: cin.status, dist: cin.dist }, ...(await state(sql, keys)) });
      }
      const [open, ...olderOpen] = await openShifts(sql, keys);
      if (open) {
        const forgotten = Date.now() - Date.parse(asJson(open.clock_in).at) >= AUTO_CLOSE_MS;
        if (!forgotten) throw new StateError(`You're still clocked in at ${open.job_address || 'another job'}. Clock out there first.`, 409);
      }
      const routeShift = isDriverRouteShift(jobId);
      let job;
      if (routeShift) {
        const moveId = jobId.slice(driverRoutePrefix.length);
        const [row] = await sql`select * from logistics_move_state where move_id = ${moveId}`;
        const move = row ? moveRecord(row) : null;
        const assignedPhone = normalizePhone(move?.driverPhone);
        const assignedName = String(move?.driverName || '').trim().toLowerCase();
        const assigned = assignedPhone ? assignedPhone === normalizePhone(identity.phone)
          : !!assignedName && assignedName === identity.name?.trim().toLowerCase();
        if (!move || move.active === false || /complete|cancel/i.test(move.status || '') || !assigned || !await canUseDriverWorksheet(sql, identity)) {
          throw new StateError("You're not assigned to this route. Check with dispatch.", 403);
        }
        job = routeClockJob(move);
      } else {
        const [row] = await sql`select * from job_shared_state where job_id = ${jobId}`;
        job = row ? jobRecord(row) : null;
        if (!job || job.active === false || !matchesWorker(job, identity)) throw new StateError("You're not on this job's crew. Check with dispatch.", 403);
      }
      if (!jobIsToday(job)) throw new StateError("This job isn't scheduled for today. Check with dispatch.", 409);
      let reading; try { reading = cleanReading(body.location, rules); } catch (e) { fail(e); }
      if (routeShift) await requireMileagePhoto(sql, { shiftId, jobId, keys });
      if (open) await autoClose(sql, open, context); // only reached for a forgotten one (checked above)
      // A second open shift can exist from before one person's phone and name sign ins were joined: close any that is also forgotten.
      for (const extra of olderOpen) if (Date.now() - Date.parse(asJson(extra.clock_in).at) >= AUTO_CLOSE_MS) await autoClose(sql, extra, context);
      const jobAddress = routeShift ? job.jobAddress : await resolveJobAddress(sql, jobId, job);
      const cached = await cachedPin(sql, jobId, jobAddress);
      const at = new Date().toISOString();
      const loc = { at, ...judge(reading, cached.pin, rules), requestId };
      const trail = [{ at, lat: loc.lat, lng: loc.lng, status: loc.status, dist: loc.dist }];
      const inserted = await sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, job_address, client_name, job_scope, clock_in, last_loc, trail)
        values (${shiftId}, ${workerKey}, ${identity.name || ''}, ${identity.phone || (workerPhone ? '+1' + workerPhone : '')}, ${jobId}, ${jobAddress}, ${job.clientName || ''}, ${job.scopeOfWork || ''},
          ${sql.json(loc)}, ${sql.json(loc)}, ${sql.json(trail)})
        on conflict do nothing returning *`;
      if (!inserted.length) throw new StateError("You're already clocked in. Refresh the app.", 409); // a second phone or a double tap won the race
      sendClockRun(sql, 'clockIn', inserted[0], context, cached.known);
      return json({ ok: true, clockIn: { at, status: loc.status, dist: loc.dist }, ...(await state(sql, keys)) });
    }

    if (op === 'clockOut') {
      const [done] = await sql`select * from field_shifts where worker_key = any(${keys}) and clock_out->>'requestId' = ${requestId}`;
      if (done) { // a retry after no signal: same answer the first tap would have got
        const cin = asJson(done.clock_in), cout = asJson(done.clock_out);
        return json({ ok: true, replayed: true, clockOut: { at: cout.at, status: cout.status, dist: cout.dist }, hoursWorked: hoursBetween(cin.at, cout.at), ...(await state(sql, keys)) });
      }
      const open = await openShift(sql, keys);
      if (!open) throw new StateError("You're not clocked in. Refresh the app.", 409);
      let summary, reading, signature;
      try { summary = cleanSummary(body, body.lang, hoursBetween(asJson(open.clock_in).at, new Date().toISOString())); signature = cleanSignature(body.signature); reading = cleanReading(body.location, rules); } catch (e) { fail(e); }
      // Current address from the source of truth (the board's job name may have been
      // filled in or corrected since clock in); keep the clock in address if none.
      const jobAddress = (await resolveJobAddress(sql, open.job_id).catch(() => '')) || open.job_address || '';
      const cached = await cachedPin(sql, open.job_id, jobAddress);
      const at = new Date().toISOString();
      const loc = { at, ...judge(reading, cached.pin, rules), requestId };
      const trail = [...(asJson(open.trail) || []), { at, lat: loc.lat, lng: loc.lng, status: loc.status, dist: loc.dist }].slice(-TRAIL_MAX);
      const [row] = await sql`update field_shifts set job_address = ${jobAddress}, clock_out = ${sql.json(loc)}, summary = ${sql.json({ ...summary, at })}, signature = ${signature}, last_loc = ${sql.json(loc)}, trail = ${sql.json(trail)}, updated_at = now()
        where id = ${open.id} and clock_out is null and clock_in = ${sql.json(asJson(open.clock_in))} returning *`;
      if (!row) throw new StateError("Your shift changed. Refresh the app before clocking out.", 409);
      sendClockRun(sql, 'clockOut', row, context, cached.known);
      return json({ ok: true, clockOut: { at, status: loc.status, dist: loc.dist }, hoursWorked: clockPayload('clockOut', { ...row, clock_in: asJson(row.clock_in), clock_out: loc, summary: asJson(row.summary) }).hoursWorked, ...(await state(sql, keys)) });
    }
    throw new StateError('Unknown clock action');
  } catch (error) { return errorResponse(error); }
}
