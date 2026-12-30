import { effectIdFor } from './effect-queue.mjs';
import { scheduleActivity } from './activity.mjs';
import { rowDueAt, pacificIso } from './daily-dispatch.mjs';
import { createHash, createHmac } from 'node:crypto';
import { fillScheduleState, identityRank, matchWorker, effectiveWorkerTimes } from './crew-text.mjs';
import { StateError } from './state.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const redact = s => String(s || '').replace(/\+?\d[\d () .-]{8,}\d/g, m => m.replace(/\D/g, '').length >= 10 ? '[redacted]' : m);
const cleanName = s => redact(s).replace(/\s+/g, ' ').trim().slice(0, 120);
function person(w) {
  let custom = w?.customData || {};
  try { if (typeof custom === 'string') custom = JSON.parse(custom); else if (typeof custom.JSON === 'string') custom = JSON.parse(custom.JSON); else if (typeof custom.json === 'string') custom = JSON.parse(custom.json); } catch { custom = {}; }
  const tags = w?.tags || custom?.tags || [];
  return { id: String(w?.id || w?.contactId || w?.contact_id || ''), name: cleanName(w?.name || w?.full_name || w?.fullName || custom?.name),
    phone: String(w?.phone || custom?.phone || ''), tags: (Array.isArray(tags) ? tags : String(tags).split(',')).filter(t => typeof t === 'string').map(t => redact(t).trim().slice(0, 60)).filter(Boolean).slice(0, 20),
    sourceBooked: Boolean(w?.jobId || w?.job_id || String(w?.status || '').toLowerCase() === 'booked') };
}
const same = (a, b) => identityRank(a, b) > 0 || (!a.id && !b.id && a.name && a.name.toLowerCase() === b.name?.toLowerCase());
const key = w => (/^[A-Za-z0-9_-]{1,160}$/.test(w.id) && !/^\d{10,}$/.test(w.id) ? w.id : '') || 'local_' + hash(JSON.stringify([w.name.toLowerCase(), w.phone.replace(/\D/g, '')])).slice(0, 24);
export function mergeCrewRoster(raw, manual = [], hidden = []) {
  const source = Array.isArray(raw) ? raw : Array.isArray(raw?.labor) ? raw.labor : Array.isArray(raw?.laborers) ? raw.laborers : raw?.name || raw?.full_name ? [raw] : [];
  const hide = w => hidden.some(h => (!h.role || ['labor', 'both'].includes(h.role)) && same(person(h), w));
  const out = source.map(person).filter(w => w.name && !hide(w));
  for (const m of manual.filter(w => w.labor)) {
    const w = person(m);
    if (w.name && !hide(w) && !out.some(x => same(x, w))) out.push(w);
  }
  return out.map(w => ({ ...w, key: key(w) }));
}
function interval(data) {
  const d = data?.reportDate, t = data?.reportTime, end = data?.reportEndDate || d, et = data?.reportEndTime;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '') || !/^\d{2}:\d{2}$/.test(t || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || !/^\d{2}:\d{2}$/.test(et || '')) return null;
  const start = d + 'T' + t, finish = end + 'T' + et;
  return finish > start ? { start, end: finish } : null;
}
export function crewRoster({ jobId, date, jobs, roster, asOf, stale }) {
  const job = jobs.find(j => j.jobId === jobId);
  if (!job) throw new StateError('Job not found', 404);
  const assigned = Array.isArray(job.crew) ? job.crew : [];
  const requested = interval(job);
  let target = requested;
  if (requested && date && date !== job.reportDate) {
    const shift = Date.parse(date + 'T00:00:00Z') - Date.parse(job.reportDate + 'T00:00:00Z');
    const shiftedEnd = Date.parse(requested.end + ':00Z') + shift;
    target = Number.isFinite(shiftedEnd) ? { start: date + requested.start.slice(10), end: new Date(shiftedEnd).toISOString().slice(0, 16) } : null;
  }
  const workers = roster.map(w => {
    const here = Boolean(matchWorker(assigned, w));
    const conflicts = [];
    let uncertain = !target || stale || w.sourceBooked;
    for (const other of jobs) {
      if (other.jobId === jobId || other.active === false) continue;
      const member = matchWorker(other.crew || [], w);
      if (!member) continue;
      const span = interval(effectiveWorkerTimes(other, member));
      if (!span) { uncertain = true; continue; }
      if (target && span.start < target.end && target.start < span.end) conflicts.push({ jobId: other.jobId, jobName: cleanName(other.jobName || other.jobAddress || other.jobId), ...span });
    }
    return { id: w.key, name: w.name, tags: w.tags, hasPhone: Boolean(w.phone.trim()), status: here ? 'assigned_here' : conflicts.length ? 'booked' : uncertain ? 'unknown' : 'free', conflicts };
  });
  return { asOf: asOf || null, stale: Boolean(stale), version: Number(job.version) || 0, assignedCount: assigned.length, crewSize: Number(job.crewSize) || null, assigned: assigned.map(w => roster.find(r => same(r, w))?.key).filter(Boolean), workers };
}
export function checkCrewChange({ jobId, version, action, workerIds, text, confirmConflict, confirmOverage }, job, roster, view) {
  if (!['add', 'remove'].includes(action) || !Number.isInteger(version) || version < 0 || !Array.isArray(workerIds) || !workerIds.length || workerIds.length > 100 || new Set(workerIds).size !== workerIds.length || workerIds.some(id => typeof id !== 'string')) throw new StateError('Invalid crew request');
  if (!text || !['default', 'now', 'custom', 'none'].includes(text.mode) || (text.mode === 'custom' && typeof text.at !== 'string')) throw new StateError('Invalid text timing');
  if (Number(job.version || 0) !== version) throw new StateError('The job changed. Review it again.', 409);
  if (job.active === false) throw new StateError('This job is closed.', 409);
  const selected = workerIds.map(id => roster.find(w => w.key === id));
  if (selected.some(w => !w)) throw new StateError('A worker is unavailable. Refresh the roster.', 409);
  const visible = workerIds.map(id => view.workers.find(w => w.id === id));
  if (visible.some(w => !w)) throw new StateError('A worker is unavailable. Refresh the roster.', 409);
  if (action === 'remove' && visible.some(w => w.status !== 'assigned_here')) throw new StateError('A worker is not assigned here.', 409);
  const additions = visible.filter(w => w.status !== 'assigned_here');
  if (action === 'add' && !additions.length) throw new StateError('Workers are already assigned here.', 409);
  const warnings = [];
  if (action === 'add') {
    if (additions.some(w => w.conflicts.length)) warnings.push({ code: 'double_booked', message: 'Selected workers have overlapping jobs.' });
    if (view.crewSize && (job.crew || []).length + additions.length > view.crewSize) warnings.push({ code: 'over_crew_size', message: 'This exceeds the planned crew size.' });
    if (additions.some(w => !w.hasPhone) && text.mode !== 'none') warnings.push({ code: 'no_phone', message: 'Workers without a phone cannot receive texts.' });
    if (additions.some(w => w.status === 'unknown')) warnings.push({ code: 'schedule_missing', message: 'Availability could not be verified.' });
  }
  return { selected, warnings, allowed: (!warnings.some(w => w.code === 'double_booked') || confirmConflict === true) && (!warnings.some(w => w.code === 'over_crew_size') || confirmOverage === true) };
}
export async function loadCrewData(sql, jobId, date, now = Date.now()) {
  const [[cache], manual, hidden, rows] = await Promise.all([
    sql`select data, updated_at from dispatch_roster_cache where kind = 'labor'`,
    sql`select contact_id as "contactId", name, phone, is_labor as labor from dispatch_manual_workers`,
    sql`select contact_id as "contactId", name, phone, role from dispatch_hidden_workers`,
    sql`select job_id, data, active, version from job_shared_state where active = true or job_id = ${jobId}`
  ]);
  const filled = await fillScheduleState(sql, new Map(rows.map(r => [r.job_id, r.data])));
  const jobs = rows.map(r => ({ ...filled.get(r.job_id), jobId: r.job_id, active: r.active, version: r.version }));
  const roster = mergeCrewRoster(cache?.data, manual, hidden);
  const asOf = cache?.updated_at ? new Date(cache.updated_at).toISOString() : null;
  const stale = !asOf || now - Date.parse(asOf) > Math.max(30, Math.min(3600, Number(process.env.ROSTER_CACHE_SECONDS) || 1800)) * 1000;
  return { jobs, roster, view: crewRoster({ jobId, date, jobs, roster, asOf, stale }), job: jobs.find(j => j.jobId === jobId) };
}

// Private contact data is included only inside the keyed digest.
export function crewPreviewToken(args, data, warnings, secret) {
  const selected = data.view.workers.filter(w => args.workerIds.includes(w.id));
  const contacts = data.selected.map(w => ({ key: w.key, id: w.id, name: w.name, phone: w.phone }));
  const payload = { ...args, confirmConflict: undefined, confirmOverage: undefined,
    selected, contacts, recipientIds: data.recipientIds || [], crewSize: data.view.crewSize, assigned: data.view.assigned, warnings, stale: data.view.stale };
  return createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
}

// Called inside the same transaction as the crew mutation. Replays skip the
// mutation and therefore never insert a second activity entry.
export async function logCrewChange(tx, session, action, state, workers, now = Date.now()) {
  for (const w of workers) {
    const reason = w.dontText ? "Don't text" : '';
    const chosen = action === 'Assigned' ? Date.parse(w.textAt) : NaN;
    const due = Number.isFinite(chosen) ? chosen : rowDueAt(state, { payload: w });
    const entry = scheduleActivity(action, state, w, effectiveWorkerTimes(state, w),
      reason || due == null ? '' : pacificIso(Math.max(now, due)), reason);
    await tx`insert into dispatch_activity (actor_id, actor_name, action, target, detail)
      values (${session?.uid || ''}, ${session?.name || ''}, ${entry.action}, ${String(entry.target || '').slice(0, 200)}, ${tx.json(entry.detail || {})})`;
  }
}

export function crewRecipientIds(args, selected, view, notified = []) {
  if (args.text.mode === 'none') return [];
  return selected.filter(w => w.phone && (args.action === 'add'
    ? view.workers.find(v => v.id === w.key)?.status !== 'assigned_here'
    : Boolean(matchWorker(notified, w)))).map(w => w.key);
}
export function crewTextRecipients(args, selected, view, notified = []) {
  const ids = crewRecipientIds(args, selected, view, notified);
  return selected.filter(w => ids.includes(w.key)).map(w => w.name);
}

export function defaultCrewTiming(job, now = Date.now()) {
  const due = rowDueAt(job, { payload: {} });
  return due == null ? 'No job start time is saved. The board will wait for a schedule.'
    : due <= now ? 'The board texts now.'
    : 'The board texts at ' + pacificIso(due) + '.';
}

export async function queueCrewEffects(tx, requestId, jobId, record, effect) {
  for (const [i, w] of effect.workers.entries()) {
    if (w.dontText || !w.phone || effect.text.mode === 'none') continue;
    const stablePlan = effect.action === 'assign' ? { textAtMode: effect.text.mode,
      ...(effect.text.mode === 'custom' && { textAt: effect.text.at }),
      ...(effect.text.mode === 'now' && { textAt: new Date(record.updatedAt).toISOString() }) } : {};
    const payload = { action: effect.action, ...(effect.action === 'remove' && effect.text.mode === 'custom' && { removeTextAtMode: 'custom', textAt: effect.text.at }), jobId, jobAddress: record.jobAddress || jobId,
      reportDate: record.reportDate || '', reportTime: record.reportTime || '', reportEndDate: record.reportEndDate || '', reportEndTime: record.reportEndTime || '',
      contactId: w.id, workerName: w.name, workerPhone: w.phone, ...stablePlan,
      ...(effect.action === 'assign' ? { assignedWorkers: [{ contactId: w.id, workerName: w.name, workerPhone: w.phone }] }
        : { removedWorkers: [{ contactId: w.id, workerName: w.name, workerPhone: w.phone }] }) };
    const effectId = effectIdFor(requestId, 'workers', 'crew-' + i);
    await tx`insert into dispatch_effects (effect_id, request_id, kind, fingerprint, status, payload, send_at)
      values (${effectId}, ${requestId}, 'workers', ${hash(JSON.stringify(payload))}, 'nightly', ${tx.json(payload)}, ${effect.text.mode === 'custom' ? effect.text.at : null})`;
  }
}

export async function prepareOrReplay(readResult, prepare) {
  const previous = await readResult();
  if (previous) return { result: { ...previous, replayed: true } };
  try { return { data: await prepare() }; }
  catch (error) {
    if (error.status === 409) {
      const committed = await readResult();
      if (committed) return { result: { ...committed, replayed: true } };
    }
    throw error;
  }
}
