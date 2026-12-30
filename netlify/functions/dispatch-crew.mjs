import { createHmac, timingSafeEqual, createHash } from 'node:crypto';
import { db, ensureSchema } from './db.mjs';
import { authorizeRead, authorizeWrite, readPayload, json, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { checkCrewChange, loadCrewData } from '../../lib/crew-ops.mjs';
import { saveState } from '../../lib/store.mjs';
import { textPlan, syncJob, logScheduleWorkers, ensureHoldTables, holdHours } from '../../lib/daily-dispatch.mjs';
import { recordEffect } from '../../lib/effect-queue.mjs';
import { refreshTimer } from '../../lib/hold-timer.mjs';
import rosterHandler from './roster.mjs';
import { sessionFromRequest } from '../../lib/session.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
function input(body) {
  const jobId = String(body.jobId || '');
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(jobId)) throw new StateError('Invalid jobId');
  const text = { mode: body.text?.mode || 'default', ...(body.text?.mode === 'custom' ? { at: body.text.at } : {}) };
  return { jobId, action: body.action, version: body.version, workerIds: body.workerIds, text,
    confirmConflict: body.confirmConflict === true, confirmOverage: body.confirmOverage === true };
}
function tokenFor(args, data, warnings) {
  if (!process.env.STATE_SYNC_TOKEN) throw new StateError('Crew confirmation is not configured.', 503);
  const selected = data.view.workers.filter(w => args.workerIds.includes(w.id));
  const payload = { ...args, confirmConflict: undefined, confirmOverage: undefined,
    selected, crewSize: data.view.crewSize, assigned: data.view.assigned, warnings, stale: data.view.stale };
  return createHmac('sha256', process.env.STATE_SYNC_TOKEN).update(JSON.stringify(payload)).digest('hex');
}
function equalToken(a, b) {
  return typeof a === 'string' && /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
async function inspect(sql, args) {
  const data = await loadCrewData(sql, args.jobId);
  const checked = checkCrewChange(args, data.job, data.roster, data.view);
  if (args.action === 'add' && (data.job.jobType === 'contract' || data.job.projectConfiguredAt)) {
    const [schedule] = await sql`select data from project_schedules where job_id = ${args.jobId}`;
    if (!schedule?.data?.start || !schedule.data.phases?.some(p => p.on !== false)) throw new StateError('Save the Project Schedule before assigning crew.', 409);
  }
  if (args.action === 'add' && args.text.mode === 'custom') textPlan(data.job, { textAtMode: 'custom', textAt: args.text.at });
  return { ...data, ...checked, token: tokenFor(args, data, checked.warnings) };
}
export default async function handler(request) {
  try {
    const url = new URL(request.url);
    if (request.method === 'GET') {
      await authorizeRead(request);
      const jobId = url.searchParams.get('jobId') || '', date = url.searchParams.get('date') || '';
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(jobId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new StateError('A jobId and date are required');
      // Reuse the board's cached roster source and refresh policy.
      const rosterUrl = new URL('/api/roster?kind=labor', request.url);
      const refreshed = await rosterHandler(new Request(rosterUrl, { headers: request.headers }));
      if (!refreshed.ok) throw new StateError('The labor roster is unavailable. Try again.', 503);
      const sql = db(); await ensureSchema(sql);
      return json((await loadCrewData(sql, jobId, date)).view);
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    const body = await readPayload(request);
    if (!['preview', 'confirm'].includes(body.op)) throw new StateError('Invalid operation');
    if (body.op === 'confirm') await authorizeWrite(request); else await authorizeRead(request);
    const args = input(body), sql = db(); await ensureSchema(sql);
    if (body.op === 'preview') {
      const data = await inspect(sql, args);
      const plan = args.action === 'add' && args.text.mode === 'default' ? textPlan(data.job) : null;
      return json({ ok: true, written: false, jobId: args.jobId, version: args.version, warnings: data.warnings,
        confirmToken: data.token, text: { mode: args.text.mode, ...(args.text.at && { at: args.text.at }),
          recipients: args.action === 'add' && args.text.mode !== 'none' ? data.selected.filter(w => w.phone).map(w => w.name) : [],
          timing: args.action === 'remove' ? 'Removal follows board notification rules.' : args.text.mode === 'default' ? plan?.textAt ? `The board texts ${holdHours()} hours before the job starts, or now if that time has passed. Planned time: ${plan.textAt}.` : 'No job start time is saved. The board will wait for a schedule.' : args.text.mode === 'none' ? 'No text will be sent.' : args.text.mode === 'now' ? 'The board sends now.' : args.text.at } });
    }
    if (typeof body.confirmToken !== 'string' || !/^[a-f0-9]{64}$/.test(body.confirmToken)) throw new StateError('Run the preview first.');
    const requestId = 'crew-' + digest(JSON.stringify([args, body.confirmToken]));
    const [previous] = await sql`select result from dispatch_requests where request_id = ${requestId}`;
    let result = previous ? { ...previous.result, replayed: true } : null;
    if (!result) {
      const data = await inspect(sql, args);
      if (!equalToken(body.confirmToken, data.token)) throw new StateError('Crew changed. Review the preview again.', 409);
      if (!data.allowed) throw new StateError('Confirm the conflict or crew size warning first.', 409);
      const selected = data.selected.filter(w => args.action === 'remove' || data.view.workers.find(v => v.id === w.key).status !== 'assigned_here');
      const workers = selected.map(w => ({ id: w.id, name: w.name, phone: w.phone,
        ...(args.action === 'add' && { dontText: args.text.mode === 'none' || !w.phone,
          ...(args.text.mode !== 'none' && w.phone && { textAtMode: args.text.mode, ...(args.text.mode === 'custom' && { textAt: args.text.at }) }) }) }));
      const payload = { action: args.action === 'add' ? 'assign' : 'remove', jobId: args.jobId, expectedVersion: args.version, requestId,
        [args.action === 'add' ? 'crewChanges' : 'removedWorkers']: workers };
      const effect = { action: payload.action, workers, text: args.text };
      result = await saveState(sql, 'job', payload, {
        contract: data.job.jobType === 'contract' || Boolean(data.job.projectConfiguredAt),
        crewGuard: async tx => {
          const fresh = await inspect(tx, args);
          if (!equalToken(body.confirmToken, fresh.token) || !fresh.allowed) throw new StateError('Crew changed. Review the preview again.', 409);
        },
        decorateResult: r => { r.crewEffect = effect; }
      });
    }
    await ensureHoldTables(sql);
    const effect = result.crewEffect;
    if (!effect) throw new StateError('Crew save record is incomplete.', 409);
    const record = result.record;
    const state = { ...record, jobId: args.jobId };
    for (const [i, w] of effect.workers.entries()) {
      if (w.dontText || !w.phone || effect.text.mode === 'none') continue;
      // Keep the recorded payload stable across retries, including immediate sends.
      const stablePlan = effect.action === 'assign' ? { textAtMode: effect.text.mode, ...(effect.text.mode === 'custom' && { textAt: effect.text.at }), ...(effect.text.mode === 'now' && { textAt: new Date(record.updatedAt).toISOString() }) } : {};
      const payload = { action: effect.action, jobId: args.jobId, jobAddress: record.jobAddress || args.jobId,
        reportDate: record.reportDate || '', reportTime: record.reportTime || '', reportEndDate: record.reportEndDate || '', reportEndTime: record.reportEndTime || '',
        contactId: w.id, workerName: w.name, workerPhone: w.phone, ...stablePlan,
        ...(effect.action === 'assign' ? { assignedWorkers: [{ contactId: w.id, workerName: w.name, workerPhone: w.phone }] }
          : { removedWorkers: [{ contactId: w.id, workerName: w.name, workerPhone: w.phone }] }) };
      await recordEffect(sql, { requestId, kind: 'workers', payload, effectKey: 'crew-' + i, nightly: true });
    }
    if (!result.replayed) {
      await logScheduleWorkers(sql, sessionFromRequest(request), effect.action === 'assign' ? 'Assigned' : 'Removed', state, effect.workers);
    }
    await syncJob(sql, args.jobId, { mode: 'due', why: 'hold' });
    await refreshTimer(sql);
    return json({ ok: true, written: true, jobId: args.jobId, version: record.version, replayed: result.replayed === true });
  } catch (error) { return errorResponse(error); }
}
