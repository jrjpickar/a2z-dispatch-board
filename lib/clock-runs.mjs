// Make runs and shift closing for the field app clock (used by netlify/functions/field-clock.mjs
// and by revoking a worker's Field App access, which closes any shift they left open).
import { queueEffectNow, sendHeldEffects } from './effect-queue.mjs';
import { clockRules, judge, jobPin, clockPayload, resolveJobAddress } from './field-clock.mjs';

const asJson = v => typeof v === 'string' ? JSON.parse(v) : v;
// After the worker has their answer: if the job's address wasn't looked up yet, look it
// up now and fill in the punch's distance, then send the Make run (with the distance).
export async function finishPunch(sql, action, row, pinKnown) {
  // Last guard: the run never goes out with a blank jobAddress if any source has one.
  if (!String(row.job_address || '').trim()) {
    const addr = await resolveJobAddress(sql, row.job_id).catch(() => '');
    if (addr) {
      const [fixed] = await sql`update field_shifts set job_address = ${addr}, updated_at = now() where id = ${row.id} returning *`;
      if (fixed) row = fixed;
      pinKnown = false;
    }
  }
  if (!pinKnown) {
    const pin = await jobPin(sql, row.job_id, row.job_address).catch(() => null);
    if (pin) {
      const field = action === 'clockOut' ? 'clock_out' : 'clock_in';
      const punch = asJson(row[field]), rules = clockRules();
      const fixed = { ...punch, ...judge({ lat: punch.lat, lng: punch.lng, acc: punch.acc }, pin, rules) };
      const trail = (asJson(row.trail) || []).map(p => p.at === punch.at ? { ...p, status: fixed.status, dist: fixed.dist } : p);
      const last = asJson(row.last_loc);
      const [updated] = action === 'clockOut'
        ? await sql`update field_shifts set clock_out = ${sql.json(fixed)}, trail = ${sql.json(trail)}, last_loc = ${sql.json(last?.at === punch.at ? fixed : last)}, updated_at = now() where id = ${row.id} and clock_out = ${sql.json(punch)} returning *`
        : await sql`update field_shifts set clock_in = ${sql.json(fixed)}, trail = ${sql.json(trail)}, last_loc = ${sql.json(last?.at === punch.at ? fixed : last)}, updated_at = now() where id = ${row.id} and clock_in = ${sql.json(punch)} returning *`;
      if (updated) row = updated;
    }
  }
  const shift = { ...row, clock_in: asJson(row.clock_in), clock_out: asJson(row.clock_out), summary: asJson(row.summary) };
  const effectId = await queueEffectNow(sql, { kind: 'clock', payload: clockPayload(action, shift), effectKey: `${row.id}-${action}` });
  return sendHeldEffects(sql, { ids: [effectId], timeoutMs: 10000 });
}
export function sendClockRun(sql, action, row, context, pinKnown = true) {
  const run = finishPunch(sql, action, row, pinKnown).catch(error => console.error('Clock webhook not sent', action, row.id, error));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(run);
  return run;
}

// Forgotten clock out: a shift open 16+ hours is closed when the worker next clocks in.
// The out time is the last location the phone sent (or the clock in, if none), marked
// autoClosed so payroll and the Time Clock flag it. Make gets a clockOut run as usual.
export async function autoClose(sql, open, context, note) {
  const cin = asJson(open.clock_in), last = asJson(open.last_loc) || cin;
  const out = { ...last, at: last.at || cin.at, autoClosed: true };
  const summary = { work: '', notes: note || 'No clock out. Closed automatically at the next clock in; the out time is the last location the phone sent.', lang: 'en', at: new Date().toISOString(), auto: true };
  const [row] = await sql`update field_shifts set clock_out = ${sql.json(out)}, summary = ${sql.json(summary)}, updated_at = now() where id = ${open.id} and clock_out is null returning *`;
  if (row) sendClockRun(sql, 'clockOut', row, context);
  return !!row;
}


// Revoking Field App access: the worker can no longer open the app to clock out, so any
// shift they left open is closed now, at the last location their phone sent, and marked
// closed automatically (payroll and the Time Clock flag it). Make gets a clockOut run.
export async function closeShiftsOnRevoke(sql, keys, context) {
  const keyList = [...new Set((keys || []).filter(Boolean))];
  if (!keyList.length) return 0;
  const open = await sql`select * from field_shifts where worker_key = any(${keyList}) and clock_out is null`;
  let closed = 0;
  for (const shift of open) if (await autoClose(sql, shift, context, 'No clock out. Field App access was removed while this shift was open; the out time is the last location the phone sent.')) closed++;
  return closed;
}
