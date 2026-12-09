import { jobState, logScheduleWorkers, textPlan } from '../../lib/daily-dispatch.mjs';
import { matchWorker } from '../../lib/crew-text.mjs';
import { db, ensureSchema } from './db.mjs';
import { authorizeWrite, readPayload, json, errorResponse, authorizeRead } from '../../lib/http.mjs';
import { jobRecord, saveState } from '../../lib/store.mjs';
import { syncJobSchedule, ghl, changeOrderPipelineId, setOpportunityValue } from '../../lib/ghl.mjs';
import { linkChangeOrder, unlinkChangeOrder } from '../../lib/change-order.mjs';
import { sessionFromRequest } from '../../lib/session.mjs';
import { logActivity } from '../../lib/activity.mjs';
import { refreshTimer } from '../../lib/hold-timer.mjs';
import { peekPoll, rememberPoll } from '../../lib/poll-cache.mjs';
// A since time a little in the past so a save that landed while the last poll ran is never missed.
function sinceParam(request) {
  const raw = new URL(request.url).searchParams.get('since');
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? new Date(t - 5000) : null;
}
export default async function handler(request) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    if (request.method === 'POST') await authorizeWrite(request);
    else await authorizeRead(request);
    if (request.method === 'GET') {
      // Repeat poll with nothing newer: answer from memory, no database wake (lib/poll-cache.mjs).
      const quick = peekPoll('jobs', sinceParam(request));
      if (quick && new URL(request.url).searchParams.get('view') !== 'closed') return json({ sharedState: [], pendingSync: quick.extra, serverTime: quick.serverTime, partial: true });
    }
    const sql = db(); await ensureSchema(sql);
    if (request.method === 'GET') {
      // ?view=closed: every job closed on the board, for the Completed tab (loaded only when it's opened).
      if (new URL(request.url).searchParams.get('view') === 'closed') {
        const [[{ now }], rows] = await Promise.all([sql`select now() as now`, sql`select job_id, data, active, version, updated_at from job_shared_state where active = false order by updated_at desc`]);
        return json({ sharedState: rows.map(jobRecord), serverTime: new Date(now).toISOString() });
      }
      // ?since=<serverTime from the last answer>: only rows changed after it (polls stay tiny).
      const since = sinceParam(request);
      const [rows, pendingSync, [{ now }]] = await Promise.all([
        since ? sql`select job_id, data, active, version, updated_at from job_shared_state where updated_at > ${since} order by updated_at desc`
              : sql`select job_id, data, active, version, updated_at from job_shared_state order by updated_at desc`,
        sql`select job_id as "jobId", last_error as error from dispatch_crm_sync where pending = true`,
        sql`select now() as now`
      ]);
      const serverTime = new Date(now).toISOString();
      if (since) rememberPoll('jobs', { max: rows.length ? new Date(rows[0].updated_at).getTime() : since.getTime(), serverTime, extra: pendingSync });
      return json({ sharedState: rows.map(jobRecord), pendingSync, serverTime, partial: !!since });
    }
    const payload = await readPayload(request);
    if (payload.action === 'complete') {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const part = type => parts.find(p => p.type === type).value;
      payload.requiredEodDate = `${part('year')}-${part('month')}-${part('day')}`;
    }
    // Change order link/unlink: link also moves the opportunity to the Change Order pipeline in GHL.
    if (payload.action === 'link_change_order') return json(await linkChangeOrder(sql, payload, sessionFromRequest(request)));
    if (payload.action === 'unlink_change_order') return json(await unlinkChangeOrder(sql, payload, sessionFromRequest(request)));
    // Record who closed or reopened a job, so a closed job still showing on the board can be traced.
    const session = sessionFromRequest(request);
    if (['complete', 'cancel'].includes(payload.action) && session && !payload.closedBy) payload.closedBy = session.name;
    if (payload.action === 'reopen' && session && !payload.reopenedBy) payload.reopenedBy = session.name;
    if (payload.action === 'send_home' && session && !payload.sentHomeBy) payload.sentHomeBy = session.name;
    if (payload.action === 'record_eod' && session) payload.eodSubmittedBy = session.name;
    if (payload.action === 'add_job_cost') payload.costAddedBy = session ? session.name : '';
    if (payload.action === 'set_worker_asset' && session) payload.assignedBy = session.name;
    // Resolve type from GHL rather than trusting a browser's jobType flag.
    let context = {};
    // Job cost tally: the rates set on the Admin page (defaults when none saved).
    if (['record_eod', 'add_job_cost'].includes(payload.action)) {
      const [row] = await sql`select value from dispatch_settings where key = 'jobCostRates'`;
      context.jobCostRates = row?.value ?? null;
    }
    if (['save_times', 'update_details'].includes(payload.action)) {
      const { opportunity } = await ghl(`/opportunities/${encodeURIComponent(payload.jobId || payload.opportunityId || '')}`);
      if (!opportunity?.id) throw new Error('Could not verify the project in GHL. Refresh and try again.');
      context.contract = [process.env.DEMO_PIPELINE_ID || 'd5Ix1SlN3YpZ5gQewZUo', changeOrderPipelineId()].includes(opportunity.pipelineId);
    }
    if (payload.action === 'assign' && Array.isArray(payload.crewChanges)) {
      const state = await jobState(sql, payload.jobId);
      const schedule = Object.hasOwn(state || {}, 'reportDate') ? state : payload;
      for (const worker of payload.crewChanges) if (worker?.textAtMode && !worker.dontText) {
        textPlan(schedule, { ...worker, workerReportDate: worker.workerTimes?.reportDate, workerReportTime: worker.workerTimes?.reportTime });
      }
    }
    const result = await saveState(sql, 'job', payload, context);
    if (!result.replayed && payload.action === 'assign') {
      const label = payload.splitDayFrom ? 'Assigned split day' : 'Assigned';
      const workers = (payload.crewChanges || []).map(w => matchWorker(result.record.crew || [], w)).filter(Boolean);
      await logScheduleWorkers(sql, session, label, { ...result.record, jobAddress: payload.jobAddress || result.record.jobAddress }, workers);
    }
    if (!result.replayed && payload.action === 'save_times') {
      await logScheduleWorkers(sql, session, 'Changed times', { ...result.record, jobAddress: payload.jobAddress || result.record.jobAddress }, result.record.crew || []);
    }
    // Comeback: the board value follows the job cost (negative). Push it to the GHL opportunity.
    // The board already shows the saved figure, so a GHL hiccup is reported, not fatal; the
    // next cost change sends the current figure again.
    if (['record_eod', 'add_job_cost', 'remove_job_cost'].includes(payload.action) && result.record?.comeback === true && !result.replayed) {
      try { result.valueSync = await setOpportunityValue(result.record.jobId, result.record.monetaryValue ?? 0); }
      catch (error) { console.error('Comeback value sync failed', error); result.valueSync = { ok: false, error: 'Saved on the board. GHL opportunity value did not update; it updates on the next cost change.' }; }
    }
    if (['complete', 'cancel', 'reopen'].includes(payload.action) && !result.replayed) {
      const label = { complete: 'Marked job completed', cancel: 'Marked job cancelled', reopen: 'Reopened job' }[payload.action];
      await logActivity(sql, session, label, payload.jobAddress || payload.jobId, { jobId: payload.jobId });
    }
    if (payload.action === 'set_worker_asset' && !result.replayed) await logActivity(sql, session, 'Set worker assets', `${payload.workerName || ''}: ${(payload.assets || []).map(x => x.assetName || x.assetId).join(', ') || 'none'} on ${payload.jobAddress || payload.jobId}`, { jobId: payload.jobId });
    if (payload.action === 'send_home' && !result.replayed) await logActivity(sql, session, 'Sent worker home', `${payload.workerName || ''} (${payload.hoursWorked} h) from ${payload.jobAddress || payload.jobId}`, { jobId: payload.jobId, hoursWorked: payload.hoursWorked });
    if (['save_times', 'reset_dispatch'].includes(payload.action)) {
      try { result.crmSync = await syncJobSchedule(sql, result.record.jobId); }
      catch { result.crmSync = { ok: false, error: 'Dispatch saved. GHL schedule sync needs a retry.' }; }
    }
    // New times can move a job's 12 hour crew send (lib/daily-dispatch.mjs): re-time it.
    if (['save_times', 'reset_dispatch', 'reopen'].includes(payload.action) && !result.replayed) {
      try { await refreshTimer(sql); } catch (error) { console.error('Crew hold timer refresh failed', error); }
    }
    return json(result);
  } catch (error) { return errorResponse(error); }
}
