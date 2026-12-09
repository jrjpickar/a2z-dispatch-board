import { createHash } from 'node:crypto';
import { StateError } from './state.mjs';
import { saveState } from './store.mjs';
import { comebackPipelineId, createComebackOpportunity } from './ghl.mjs';
import { queueEffectNow, sendHeldEffects } from './effect-queue.mjs';
// Labor booking guard rails (server copy of the Book Job sheet checks, so a stale tab,
// a double submit or a hand-made request can't book a broken job).
const PAYMENT_TERMS = ['net-1', 'net-7', 'net-30', 'net-45', 'net-60'];
export function checkLaborFields(p) {
  const missing = [['firstName', 'client first name'], ['lastName', 'client last name'], ['jobAddress', 'job address']]
    .filter(([k]) => !String(p[k] || '').trim()).map(([, label]) => label);
  if (missing.length) throw new StateError(`Missing ${missing.join(', ')}.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.reportDate || ''))) throw new StateError('Report date is required.');
  if (!/^\d{2}:\d{2}$/.test(String(p.reportTime || ''))) throw new StateError('Report time is required.');
  if (!/^\+1\d{10}$/.test(String(p.clientPhone || ''))) throw new StateError('Client phone must be in +15555555555 format.');
  if (!PAYMENT_TERMS.includes(p.paymentTerms)) throw new StateError('Pick Payment Terms.');
  const crew = Number(p.crewSize);
  if (!Number.isInteger(crew) || crew < 1 || crew > 30) throw new StateError('Crew size must be 1 to 30.');
}
const pacificYmd = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
// Past dates and dates more than 120 days out (usually a year typo) need a confirm.
export function reportDateIssue(ymd, now = new Date()) {
  const today = pacificYmd(now);
  if (ymd < today) return `Report date ${ymd} is in the past.`;
  if (ymd > pacificYmd(new Date(now.getTime() + 120 * 864e5))) return `Report date ${ymd} is more than 4 months out. Check the year.`;
  return '';
}
// Loose address match: house number + street name ("123 N Main Street, Irvine" = "123 main st").
const DIRS = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west']);
export function addressKey(address) {
  const words = String(address || '').toLowerCase().split(',')[0].replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  if (!/^\d/.test(words[0])) return words.join(' ');
  const street = words.slice(1).find(w => !DIRS.has(w)) || '';
  return words[0] + ' ' + street;
}
export function createdId(value) {
  let parsed = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { parsed = { opportunityId: value.trim() }; } }
  const id = parsed?.opportunityId || parsed?.jobId || parsed?.id || parsed?.opportunity?.id || parsed?.data?.opportunityId || '';
  if (/MAP_CREATED|REPLACE/i.test(String(id)) || !/^[A-Za-z0-9_-]{10,80}$/.test(String(id))) throw new StateError('Make must return the created opportunity ID. Check Make history before creating again.', 502);
  return String(id);
}
// A Comeback is a fix-up visit on a contract job. It books like a labor job (client, address,
// dates, crew) but into the Comebacks pipeline, and the board lists it with contract work.
// The server sets the pipeline and flags, never the browser.
export function comebackPayload(payload) {
  const pipelineId = comebackPipelineId();
  if (!pipelineId) throw new StateError('Comeback booking is not set up. Add COMEBACK_PIPELINE_ID in Netlify first.', 503);
  const comebackOfJobId = String(payload.comebackOfJobId || '').trim();
  if (!comebackOfJobId) throw new StateError('Pick the parent opportunity this comeback is for.');
  // Value starts at 0; it becomes the negative job cost as costs come in.
  return { ...payload, jobType: 'comeback', sourceType: 'comeback', comeback: true, pipelineId, comebackOfJobId,
    comebackOfJobName: String(payload.comebackOfJobName || '').slice(0, 200), monetaryValue: 0 };
}
export async function createDispatch(sql, kind, payload) {
  const comeback = kind === 'job' && payload.jobType === 'comeback';
  if (comeback) payload = comebackPayload(payload);
  else if (kind === 'job' && (payload.jobType && payload.jobType !== 'hourly' || ['demo', 'contract', 'change_order'].includes(payload.sourceType) || payload.pipelineId && payload.pipelineId !== (process.env.LABOR_PIPELINE_ID || 'RAP4Cqc1jKRTHaakYTL4'))) {
    throw new StateError('Contract (Demo) projects must be created in GHL or Make, not booked from the dispatch board.', 403);
  }
  else if (kind === 'job' && payload.comeback) { payload = { ...payload }; delete payload.comeback; }
  const requestId = String(payload.requestId || '');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) throw new StateError('Creation requestId is required', 428);
  if (payload.action !== 'create') throw new StateError('Only creation is supported here');
  let confirmedOpportunityValue;
  let confirmedReportDate, confirmedDuplicate;
  if (kind === 'job') {
    ({ confirmedOpportunityValue, confirmedReportDate, confirmedDuplicate, ...payload } = payload);
    checkLaborFields(payload);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({ kind, payload })).digest('hex');
  let creation = await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`create:${requestId}`}, 0))`;
    const [row] = await tx`select * from dispatch_creations where request_id = ${requestId}`;
    if (row) {
      if (row.fingerprint !== fingerprint) throw new StateError('This creation attempt already exists with different details. Check Make before starting another.', 409);
      return row;
    }
    if (kind === 'job') {
      const raw = payload.monetaryValue;
      const blank = raw == null || (typeof raw === 'string' && raw.trim() === '');
      if (blank && !comeback) throw new StateError('Enter the job value. It is required unless this is a Comeback.');
      const value = blank ? null : typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
      if (value !== null && (!Number.isFinite(value) || value < 0)) {
        throw new StateError('Enter a valid, nonnegative opportunity value.');
      }
      if (!comeback && (value === null || value === 0 || value >= 10000) && confirmedOpportunityValue !== value) {
        throw new StateError('Confirm the opportunity value before booking this labor job.', 428);
      }
      const dateIssue = reportDateIssue(payload.reportDate);
      if (dateIssue && confirmedReportDate !== payload.reportDate) throw new StateError(dateIssue + ' Confirm the date before booking.', 428);
      if (confirmedDuplicate !== true) {
        const key = addressKey(payload.jobAddress);
        const same = (await tx`select job_id, data->>'jobAddress' as address from job_shared_state
          where active and data->>'reportDate' = ${payload.reportDate}`).filter(r => key && addressKey(r.address) === key);
        if (same.length) throw new StateError(`A labor job at ${same[0].address} is already booked for ${payload.reportDate}. Confirm before booking it again.`, 428);
      }
    }
    await tx`insert into dispatch_creations (request_id, kind, fingerprint, payload, status) values (${requestId}, ${kind}, ${fingerprint}, ${tx.json(payload)}, 'sending')`;
    return { status: 'new' };
  });
  if (creation.result) return creation.result;
  if (creation.status === 'sending' || creation.status === 'uncertain') throw new StateError('Creation already attempted but not confirmed. Check Make history before creating again.', 409);
  if (creation.status === 'new') {
    const url = kind === 'job'
      ? process.env.JOB_ACTION_WEBHOOK || 'https://hook.us2.make.com/s2ijm77vf023z47b1dncn4jm9yt11w1d'
      : process.env.BOOK_CONTAINER_WEBHOOK || 'https://hook.us2.make.com/30np7d1bieaapqcluxlkxdgbg8l5pw2w';
    try {
      // A Comeback is created and moved into the Comebacks pipeline in GHL by this server, not by Make.
      const id = comeback
        ? (await createComebackOpportunity(payload)).id
        : createdId(await (async () => {
          const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20000),
            headers: { 'content-type': 'application/json', ...(process.env.MAKE_API_KEY ? { 'x-make-apikey': process.env.MAKE_API_KEY } : {}) },
            body: JSON.stringify({ ...payload, eventId: requestId }) });
          if (!response.ok) throw new Error('Make did not confirm creation');
          return response.text();
        })());
      await sql`update dispatch_creations set opportunity_id = ${id}, status = 'seed_pending', updated_at = now() where request_id = ${requestId}`;
      creation = { opportunity_id: id };
    } catch {
      await sql`update dispatch_creations set status = 'uncertain', updated_at = now() where request_id = ${requestId}`;
      throw new StateError('Creation was not confirmed with an opportunity ID. Check Make / GHL before starting another.', 502);
    }
  }
  const id = creation.opportunity_id;
  // A lost browser connection cannot prevent dispatch state from being seeded.
  // A retry after a failed DB seed uses the stored ID, never calls Make again.
  const state = await saveState(sql, kind === 'job' ? 'job' : 'move', {
    ...payload, jobId: id, moveId: id, opportunityId: id, sourceOpportunityId: id,
    crew: [], assignedWorkers: [], expectedVersion: 0, requestId: `${requestId}-state`, action: 'create', active: true
  });
  const result = { ...state, opportunityId: id };
  if (comeback) result.comebackRun = await queueComebackRun(sql, payload, id);
  await sql`update dispatch_creations set status = 'confirmed', result = ${sql.json(result)}, updated_at = now() where request_id = ${requestId}`;
  return result;
}


// After the opportunity exists: one run to COMEBACK_WEBHOOK with the job id, dates and times.
// Recorded first so a failure shows under Admin > Make / GHL problems with Retry. Never fails the booking.
export async function queueComebackRun(sql, payload, jobId) {
  const run = {
    action: 'comebackBooked', jobId, opportunityId: jobId, comeback: true, pipelineId: payload.pipelineId,
    jobAddress: payload.jobAddress || '', clientName: payload.clientName || '', clientPhone: payload.clientPhone || '',
    comebackOfJobId: payload.comebackOfJobId || '', comebackOfJobName: payload.comebackOfJobName || '',
    reportDate: payload.reportDate || '', reportTime: payload.reportTime || '',
    reportEndDate: payload.reportEndDate || '', reportEndTime: payload.reportEndTime || '',
    nightWork: !!payload.nightWork, crewSize: payload.crewSize ?? null, scopeOfWork: payload.scopeOfWork || '',
    bookedBy: payload.bookedBy || '', bookedAt: new Date().toISOString()
  };
  try {
    const effectId = await queueEffectNow(sql, { kind: 'comeback', payload: run, effectKey: jobId });
    const sent = await sendHeldEffects(sql, { ids: [effectId] });
    return { effectId, sent: sent.sent.includes(effectId) };
  } catch (error) { console.error('Comeback webhook not sent', error); return { sent: false }; }
}
