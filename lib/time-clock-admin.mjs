import { createHash } from 'node:crypto';
import { StateError } from './state.mjs';
import { queueEffectNow, sendHeldEffects } from './effect-queue.mjs';
import { clockPayload, jsonSafe } from './field-clock.mjs';
export const clockRevision = r => createHash('sha256').update(JSON.stringify([r.clock_in, r.clock_out, r.summary])).digest('hex');
const parse = v => typeof v === 'string' ? JSON.parse(v) : v;
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw new StateError('Enter a valid date and time with a timezone.');
  if (new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) throw new StateError('Enter a real calendar date.');
  return new Date(value).toISOString();
}
export function correction(row, body, now = Date.now()) {
  const reason = String(body.reason || '').trim();
  if (reason.length < 5 || reason.length > 500) throw new StateError('Enter a reason from 5 to 500 characters.');
  if (!['clockOut', 'adjust'].includes(body.op)) throw new StateError('Unknown time-clock action.');
  if (body.op === 'clockOut' && row.clock_out) throw new StateError('Already clocked out. Refresh the board.', 409);
  const cin = parse(row.clock_in), cout = parse(row.clock_out);
  const start = body.op === 'clockOut' ? cin.at : instant(body.clockInAt);
  const end = body.op === 'clockOut' ? instant(body.clockOutAt) : cout ? instant(body.clockOutAt) : null;
  if (Date.parse(start) > now || (end && Date.parse(end) > now)) throw new StateError('Punch times cannot be in the future.');
  if (end && Date.parse(end) < Date.parse(start)) throw new StateError('Clock out must be at or after clock in.');
  const manual = at => ({ at, lat: null, lng: null, acc: null, dist: null, status: 'manual', manual: true });
  const newIn = start === cin.at ? cin : manual(start);
  const newOut = end ? end === cout?.at ? cout : manual(end) : null;
  if (JSON.stringify(newIn) === JSON.stringify(cin) && JSON.stringify(newOut) === JSON.stringify(cout)) throw new StateError('No time changes to save.');
  return { clock_in: newIn, clock_out: newOut, reason };
}
export async function editClock(sql, session, body, context) {
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(String(body.requestId || ''))) throw new StateError('A unique requestId is required.', 428);
  const fingerprint = createHash('sha256').update(JSON.stringify([body.shiftId, body.op, body.clockInAt, body.clockOutAt, body.reason, body.revision])).digest('hex');
  const result = await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${body.requestId}, 0))`;
    const [prior] = await tx`select * from time_clock_audit where request_id = ${body.requestId}`;
    if (prior) {
      if (prior.fingerprint !== fingerprint || prior.actor_id !== session.uid) throw new StateError('Request ID already used.', 409);
      return { replayed: true, effectId: prior.effect_id };
    }
    const [raw] = await tx`select * from field_shifts where id = ${String(body.shiftId || '').slice(0, 200)} for update`;
    if (!raw) throw new StateError('Shift not found.', 404);
    const row = { ...raw, clock_in: parse(raw.clock_in), clock_out: parse(raw.clock_out), summary: parse(raw.summary) };
    if (body.revision !== clockRevision(row)) throw new StateError('This shift changed. Refresh before editing.', 409);
    await tx`select pg_advisory_xact_lock(hashtextextended(${'clock-worker:' + row.worker_key}, 0))`;
    const change = correction(row, body);
    const overlaps = await tx`select id from field_shifts where id <> ${row.id}
      and (worker_key = ${row.worker_key} or (${row.worker_phone} <> '' and worker_phone = ${row.worker_phone}))
      and (clock_in->>'at')::timestamptz < ${change.clock_out?.at || new Date().toISOString()}::timestamptz
      and (clock_out is null or (clock_out->>'at')::timestamptz > ${change.clock_in.at}::timestamptz) limit 1`;
    if (overlaps.length) throw new StateError('These times overlap another shift for this worker.', 409);
    const summary = body.op === 'clockOut' ? { work: '', notes: change.reason, manual: true, at: new Date().toISOString() } : row.summary;
    const [saved] = await tx`update field_shifts set clock_in = ${tx.json(change.clock_in)}, clock_out = ${change.clock_out ? tx.json(change.clock_out) : null}, summary = ${summary ? tx.json(summary) : null}, updated_at = now() where id = ${row.id} returning *`;
    let effectId = null;
    if (body.op === 'clockOut') {
      const payload = { ...clockPayload('clockOut', { ...saved, clock_in: change.clock_in, clock_out: change.clock_out, summary }), manual: true, adjustedBy: jsonSafe(session.name), adjustmentReason: jsonSafe(change.reason) };
      effectId = await queueEffectNow(tx, { kind: 'clock', payload, effectKey: body.requestId });
    }
    await tx`insert into time_clock_audit (request_id, fingerprint, shift_id, actor_id, actor_name, reason, operation, before_data, after_data, effect_id)
      values (${body.requestId}, ${fingerprint}, ${row.id}, ${session.uid}, ${session.name}, ${change.reason}, ${body.op},
      ${tx.json({ clockIn: row.clock_in, clockOut: row.clock_out, summary: row.summary })}, ${tx.json({ clockIn: change.clock_in, clockOut: change.clock_out, summary })}, ${effectId})`;
    return { replayed: false, effectId };
  });
  if (result.effectId) {
    const task = sendHeldEffects(sql, { ids: [result.effectId], timeoutMs: 10000 }).catch(() => {});
    if (context?.waitUntil) context.waitUntil(task); else await task;
  }
  return { ok: true, ...result, sync: body.op === 'clockOut' ? 'queued' : 'board-only' };
}
