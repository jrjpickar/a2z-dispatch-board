// Senior admin tools (Admin page). Senior admins only, except that problems,
// activity and history can be shared read-only with all admins (lib/layout.mjs).
//   GET  /api/senior?view=activity   -> { activity: [...] }       who did what, newest first
//   GET  /api/senior?view=problems   -> { effects, crm, crew, texts } Make runs and GHL syncs that didn't go through,
//                                       crew sends stuck on the server, and each schedule text problem
//   GET  /api/senior?view=history    -> { sends: [...] }          EOD sheets + Project Schedule PDFs sent
//   GET  /api/senior?view=pending    -> { jobs: [...], held: [...] } crew sends waiting for their 12 hour mark, and undo-window holds
//   GET  /api/senior?view=texts      -> schedule text tracker (per job and worker: waiting, sent, delivered, failed, overdue)
//   GET  /api/senior?view=settings   -> senior settings
//   POST /api/senior { action: "text_now", jobId, keys? }  send the job + text to crew members missing it (senior)
//   POST /api/senior { action: "retry_effect" | "resolve_effect", effectId }
//   POST /api/senior { action: "retry_crm" | "resolve_crm", jobId }
//   POST /api/senior { action: "save_settings", defaultAssignedUserId?, defaultMarkupPercent?, adminPin?, clearAdminPin? }
import { resubmitWorkflow } from '../../lib/webhook-resubmit.mjs';
import { db, ensureSchema } from './db.mjs';
import { json, authorizeWrite, readPayload, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { requireSenior } from '../../lib/session.mjs';
import { requirePanel } from '../../lib/layout.mjs';
import { logActivity, recentActivity, logSend, sendHistory } from '../../lib/activity.mjs';
import { seniorSettings, saveSettings, previewCrewText } from '../../lib/settings.mjs';
import { sendWorkflow, workflows, webhookUrl } from '../../lib/effects.mjs';
import { syncJobSchedule } from '../../lib/ghl.mjs';
import { QUIET_STATUSES, afterEffect } from '../../lib/effect-queue.mjs';
import { holdSchedule, rowWorkers, holdHours, sendWorkersNow } from '../../lib/daily-dispatch.mjs';
import { textTracker, ackTexts, crewProblems } from '../../lib/text-tracker.mjs';
import { refreshTimer } from '../../lib/hold-timer.mjs';

const KIND_LABELS = { project_schedule: 'Project Schedule PDF', workers: 'Worker notification', drivers: 'Driver notification', job_details: 'Job details update', job_stage: 'Job stage (complete/cancel)', container: 'Container update', container_slack: 'Container Slack post', driver_log: 'Driver log', eod_sheet: 'EOD sheet', job_log: 'Job log', worker_sent_home: 'Worker sent home', split_day: 'Split day booking', job_hours: 'Job hours', labor_added: 'Laborer added', comeback: 'Comeback booked', logistics_reminder: 'Logistics reminder', labor_reminder: 'Labor reminder', crew_text: 'Crew schedule text', clock: 'Clock in / out', worker_request: 'Field app request' };
const recordName = p => p ? String(p.jobName || p.jobAddress || p.clientName || p.workerName || p.driverName || '') : '';
const effectWorkers = p => {
  if (!p) return [];
  const list = Array.isArray(p.removedWorkers) && p.removedWorkers.length ? p.removedWorkers : Array.isArray(p.textWorkers) && p.textWorkers.length ? p.textWorkers : p.workerName ? [p] : [];
  return [...new Set(list.map(w => String(w?.workerName || w?.name || '').trim()).filter(Boolean))].slice(0, 12);
};

async function problems(sql) {
  // Nothing counts as a problem until Make has had 45 s to answer. A run still
  // marked "sending" after that never got an answer (Make or Netlify timed out).
  // Runs still waiting on purpose are not problems: 'scheduled' (undo window) and
  // 'nightly' (crew hold, waiting for 12 hours before the job). Those show under Pending sends.
  const effects = (await sql`select effect_id, kind, status, last_error, payload, created_at, updated_at from dispatch_effects
    where not (status = any(${QUIET_STATUSES})) and updated_at < now() - interval '45 seconds'
    order by updated_at desc limit 100`).map(r => ({
      id: r.effect_id, kind: r.kind, webhook: workflows[r.kind] ? webhookUrl(r.kind) : '', label: KIND_LABELS[r.kind] || r.kind, status: r.status,
      error: r.status === 'sending' ? 'No answer from Make (timed out). Check Make history.' : (r.last_error || ''),
      jobId: String(r.payload?.jobId || r.payload?.moveId || r.payload?.opportunityId || ''), name: recordName(r.payload),
      action: String(r.payload?.action || ''), canRetry: !!r.payload && !!workflows[r.kind], at: r.updated_at || r.created_at,
      // More to go on: who it was for, which day, and when it was first tried.
      workers: effectWorkers(r.payload), date: String(r.payload?.reportDate || r.payload?.date || ''), createdAt: r.created_at
    }));
  const crm = (await sql`select c.job_id, c.last_error, c.updated_at, s.data from dispatch_crm_sync c
    left join job_shared_state s on s.job_id = c.job_id where c.pending = true and c.updated_at < now() - interval '45 seconds' order by c.updated_at desc limit 100`).map(r => ({
      jobId: r.job_id, error: r.last_error || '', at: r.updated_at, name: String(r.data?.jobAddress || r.data?.clientName || '')
    }));
  // Schedule texts that should have gone out and didn't (Admin > Schedule text tracker).
  // Each worker, not just a count, so the board shows who and why without opening the tracker.
  let texts = { problems: 0, jobs: 0, rows: [] };
  try {
    const t = await textTracker(sql);
    const rows = t.jobs.flatMap(j => j.workers.filter(w => w.problem).map(w => ({ jobId: j.jobId, job: j.name, date: j.date, name: w.name, phone: w.phone, status: w.status, label: w.label, detail: w.detail, at: w.at })));
    texts = { problems: t.summary.problems, jobs: t.jobs.filter(j => j.problems).length, rows: rows.slice(0, 40) };
  } catch (error) { console.error('Text tracker check failed', error); texts.error = 'Schedule text tracker check failed: ' + error.message; }
  // Crew runs held on the server that can't or didn't go out (no job date, overdue, dropped).
  let crew = [];
  try { crew = await crewProblems(sql); } catch (error) { console.error('Crew send check failed', error); crew = [{ type: 'check_failed', label: 'Crew send check failed', detail: error.message, workers: [] }]; }
  return { effects, crm, crew, texts };
}
// Pending sends: crew runs held until 12 hours before the job (grouped per job, with
// when they go out), plus undo-window holds that have not gone yet.
const ACTION_LABELS = { assign: 'Schedule text + worker notification', remove: 'Remove notification', split_day_assign: 'Split day text + notification' };
async function pending(sql) {
  const schedule = await holdSchedule(sql);
  const ids = schedule.map(j => j.jobId);
  const states = new Map(ids.length ? (await sql`select job_id, data, active from job_shared_state where job_id = any(${ids})`).map(r => [r.job_id, { ...(typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {})), active: r.active }]) : []);
  const iso = ms => ms == null ? '' : new Date(ms).toISOString();
  const jobs = schedule.map(j => {
    const state = states.get(j.jobId) || {};
    const first = j.rows[0]?.payload || {};
    return {
      jobId: j.jobId,
      name: String(state.jobAddress || state.clientName || recordName(first) || j.jobId),
      start: iso(j.start), dueAt: iso(j.dueAt), overdue: j.dueAt != null && j.dueAt < Date.now() - 5 * 60e3,
      waiting: j.dueAt == null ? (state.active === false ? 'Job is closed; these will be dropped' : 'Waits for a job date, or Send now') : '',
      items: j.rows.map(r => ({
        id: r.effect_id, kind: r.kind, action: String(r.payload?.action || ''),
        label: ACTION_LABELS[r.payload?.action] || KIND_LABELS[r.kind] || r.kind,
        workers: rowWorkers(r.payload || {}).map(w => String(w.workerName || w.workerPhone || '').trim()).filter(Boolean)
      }))
    };
  }).sort((a, b) => (a.dueAt || '9999') < (b.dueAt || '9999') ? -1 : 1);
  const held = (await sql`select effect_id, kind, payload, due_at, created_at from dispatch_effects where status = 'scheduled' order by due_at nulls last limit 100`).map(r => ({
    id: r.effect_id, kind: r.kind, label: KIND_LABELS[r.kind] || r.kind, name: recordName(r.payload), action: String(r.payload?.action || ''), dueAt: r.due_at
  }));
  return { holdHours: holdHours(), jobs, held };
}
async function history(sql) {
  const sends = await sendHistory(sql);
  // Project Schedules sent before the log existed still show, from their last-sent stamp.
  const older = await sql`select job_id, data, sent_at, sent_file from project_schedules where sent_at is not null`;
  for (const r of older) {
    if (sends.some(s => s.kind === 'project_schedule' && s.jobId === r.job_id)) continue;
    sends.push({ id: `ps-${r.job_id}`, at: r.sent_at, kind: 'project_schedule', jobId: r.job_id, jobName: String(r.data?.jobName || r.data?.jobAddr || ''), fileName: r.sent_file || '', status: 'sent', detail: 'last send before history started' });
  }
  return sends.sort((a, b) => new Date(b.at) - new Date(a.at));
}

export default async function handler(request) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
    const sql = db(); await ensureSchema(sql);
    if (request.method === 'GET') {
      const view = new URL(request.url).searchParams.get('view');
      // Problems, activity and send history can be shared with every admin (read-only)
      // from the Admin page layout. Settings stay senior only.
      const panel = { problems: 'problems', activity: 'activity', history: 'history', pending: 'pending', texts: 'textTracker' }[view];
      if (panel) await requirePanel(request, sql, panel); else await requireSenior(request, sql);
      if (view === 'activity') return json({ activity: await recentActivity(sql) });
      if (view === 'problems') return json(await problems(sql));
      if (view === 'pending') return json(await pending(sql));
      if (view === 'texts') return json(await textTracker(sql));
      if (view === 'history') {
        const runs = (await sql`select effect_id, kind, status, last_error, payload, created_at, updated_at from dispatch_effects order by created_at desc limit 500`).map(r => ({
          id: r.effect_id, kind: r.kind, label: KIND_LABELS[r.kind] || r.kind, status: r.status,
          jobId: String(r.payload?.jobId || r.payload?.moveId || r.payload?.opportunityId || ''),
          jobName: recordName(r.payload), date: String(r.payload?.date || r.payload?.reportDate || ''),
          at: r.created_at, error: r.last_error || '', webhook: workflows[r.kind] ? webhookUrl(r.kind) : '',
          canResubmit: !!r.payload && !!workflows[r.kind] && !['scheduled', 'cancelled', 'nightly'].includes(r.status) && (r.status !== 'sending' || Date.now() - new Date(r.updated_at).getTime() >= 60000)
        }));
        return json({ sends: await history(sql), runs });
      }
      if (view === 'settings') return json(await seniorSettings(sql));
      throw new StateError('Unknown view');
    }
    await authorizeWrite(request);
    const session = await requireSenior(request, sql);
    const body = await readPayload(request);
    if (['resubmit_effect', 'resubmit_schedule'].includes(body.action)) {
      const result = await resubmitWorkflow(sql, body, session);
      return json(result, result.ok || result.replayed ? 200 : 502);
    }
    if (body.action === 'retry_effect' || body.action === 'resolve_effect') {
      const effectId = String(body.effectId || '');
      const [row] = await sql`select * from dispatch_effects where effect_id = ${effectId}`;
      if (!row) throw new StateError('That workflow was not found.', 404);
      if (row.status === 'confirmed') return json({ ok: true, ...(await problems(sql)) });
      // A crew run waiting for its 12 hour mark is not stuck: Retry would send it early and
      // Acknowledge would stop it from ever going out. It is handled by Pending sends / Send now.
      if (row.status === 'nightly' || row.status === 'scheduled') throw new StateError('This run is waiting to send on schedule, not stuck. See Pending sends, or use Send now on the job.', 409);
      const label = KIND_LABELS[row.kind] || row.kind, name = recordName(row.payload);
      if (body.action === 'resolve_effect') {
        await sql`update dispatch_effects set status = 'confirmed', last_error = 'Acknowledged by ' || ${session.name}, updated_at = now() where effect_id = ${effectId}`;
        await logActivity(sql, session, `Acknowledged ${label}`, name, { effectId });
        return json({ ok: true, ...(await problems(sql)) });
      }
      if (!row.payload || !workflows[row.kind]) throw new StateError('This one was sent before retries were possible. Check Make, then Acknowledge it.', 409);
      // Same eventId as the first try, so a Make filter on eventId can drop duplicates.
      try {
        const sent = await sendWorkflow(row.kind, row.payload, effectId);
        await sql`update dispatch_effects set status = 'confirmed', last_error = null, updated_at = now() where effect_id = ${effectId}`;
        await afterEffect(sql, row.kind, row.payload);
        if (row.kind === 'eod_sheet') await logSend(sql, { kind: 'eod_sheet', jobId: row.payload.jobId, jobName: name, fileName: sent.fileName, status: 'sent', detail: 'retry' });
        await logActivity(sql, session, `Retried ${label}`, name, { effectId, result: 'sent' });
      } catch (error) {
        await sql`update dispatch_effects set status = 'uncertain', last_error = ${String(error.message).slice(0, 300)}, updated_at = now() where effect_id = ${effectId}`;
        await logActivity(sql, session, `Retried ${label}`, name, { effectId, result: 'failed', error: error.message });
        return json({ error: `Retry failed: ${error.message}`, ...(await problems(sql)) }, 502);
      }
      return json({ ok: true, ...(await problems(sql)) });
    }
    if (body.action === 'resolve_all') {
      const cleared = await sql`update dispatch_effects set status = 'confirmed', last_error = 'Acknowledged by ' || ${session.name}, updated_at = now()
        where not (status = any(${QUIET_STATUSES})) and updated_at < now() - interval '45 seconds' returning effect_id`;
      await logActivity(sql, session, 'Acknowledged all Make problems', `${cleared.length} runs`);
      return json({ ok: true, ...(await problems(sql)) });
    }
    if (body.action === 'retry_crm') {
      const jobId = String(body.jobId || '');
      if (!jobId) throw new StateError('jobId required');
      const result = await syncJobSchedule(sql, jobId);
      await logActivity(sql, session, 'Retried GHL schedule sync', jobId, { result: result.ok ? 'sent' : 'failed' });
      return json({ ...(result.ok ? { ok: true } : { error: 'GHL still refused the schedule update.' }), ...(await problems(sql)) }, result.ok ? 200 : 502);
    }
    if (body.action === 'resolve_crm') {
      // Clears the stuck sync without calling GHL or Make. The board keeps its saved times.
      const jobId = String(body.jobId || '');
      if (!jobId) throw new StateError('jobId required');
      const cleared = await sql.begin(async tx => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`job:${jobId}`}, 0))`;
        return tx`update dispatch_crm_sync set pending = false, last_error = 'Acknowledged by ' || ${session.name}, updated_at = now()
          where job_id = ${jobId} and pending = true returning job_id`;
      });
      if (cleared.length) await logActivity(sql, session, 'Acknowledged GHL schedule sync', jobId);
      return json({ ok: true, ...(await problems(sql)) });
    }
    if (body.action === 'text_now') {
      const jobId = String(body.jobId || '').slice(0, 160);
      if (!jobId) throw new StateError('Pick the job');
      const keys = (Array.isArray(body.keys) ? body.keys : []).map(k => String(k).slice(0, 160)).slice(0, 40);
      const result = await sendWorkersNow(sql, jobId, { keys });
      try { await refreshTimer(sql); } catch {}
      await logActivity(sql, session, 'Sent schedule text from the text tracker', String(body.jobName || jobId).slice(0, 200), { jobId, keys, makeSent: result.makeSent, texted: result.texted, ok: result.ok });
      const error = result.skipped === 'closed' ? 'This job is closed.' : result.skipped === 'no_date' ? 'This job has no date yet.' : 'Some of it did not finish. Check Make / GHL problems.';
      return json({ ...(result.ok ? { ok: true } : { error }), ...result, tracker: await textTracker(sql) }, result.ok ? 200 : 502);
    }
    if (body.action === 'ack_text' || body.action === 'unack_text') {
      const jobId = String(body.jobId || '').slice(0, 160);
      if (!jobId) throw new StateError('Pick the job');
      const undo = body.action === 'unack_text';
      const count = await ackTexts(sql, { jobId, items: body.items, by: session.name, undo });
      if (count) await logActivity(sql, session, undo ? 'Undid schedule text acknowledge' : 'Acknowledged schedule text problem', `${String(body.jobName || jobId).slice(0, 160)} (${count} ${count === 1 ? 'worker' : 'workers'})`, { jobId, items: body.items });
      return json({ ok: true, count, tracker: await textTracker(sql) });
    }
    if (body.action === 'preview_crew_text') return json(previewCrewText(body.crewText));
    if (body.action === 'save_settings') {
      const changed = await saveSettings(sql, body, session.name);
      if (changed.length) await logActivity(sql, session, 'Changed settings', changed.join(', '));
      return json({ ok: true, settings: await seniorSettings(sql) });
    }
    throw new StateError('Unknown action');
  } catch (error) { return errorResponse(error); }
}
