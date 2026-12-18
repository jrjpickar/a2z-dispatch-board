import { effectiveWorkerTimes, identityRank, matchWorker } from './crew-text.mjs';
import { validateLogisticsBooking } from './logistics-booking.mjs';
import { sheetCost, dayCost, extraCost, normalizeRates, jobCostTotal } from './job-cost.mjs';
// Pure mutation rules. Client snapshots never replace unrelated server fields.
export class StateError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const has = (o, k) => Object.hasOwn(o, k);
const pick = (o, fields) => Object.fromEntries(fields.filter(k => has(o, k)).map(k => [k, o[k]]));
export const TIMES = ['reportDate', 'reportTime', 'reportEndDate', 'reportEndTime'];
const DETAILS = ['jobAddress', 'clientName', 'clientPhone', 'scopeOfWork', 'toolsRequired', 'monetaryValue', 'paymentTerms', 'crewSize'];
const MOVE_META = ['sourceOpportunityId', 'opportunityId', 'jobId', 'targetType', 'sourceType', 'pipelineId', 'jobType', 'addonType', 'bookingMode'];
const MOVE_DETAILS = [...DETAILS, 'firstName', 'lastName', 'deliveryAddress', 'destinationAddress', 'pickupAddress', 'notes', 'equipment', 'containerSize', 'movementType', 'loadCount', 'loadNumber'];
const MOVE_TIMES = [...TIMES, 'requestedDate', 'requestedTime', 'scheduledDate', 'scheduledTime', 'date', 'time', 'scheduledStart'];
// Night work: the shift starts in the PM and ends the next morning. Stored with the job's
// schedule and sent to Make with every job payload; a reset leaves it alone.
const nightFlag = v => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
function applyNight(data, input) { if (has(input, 'nightWork')) data.nightWork = nightFlag(input.nightWork); }
const emptyTimes = () => Object.fromEntries(TIMES.map(k => [k, '']));
export const STOP_TYPES = ['pickup', 'delivery', 'dropoff', 'stop'];
const randomStopId = () => `stop_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
// A route's stops are the source of truth for pickup/destination once set.
// Order in the array IS the route sequence; there is no separate index field to drift out of sync.
export function normalizeStops(value) {
  const list = Array.isArray(value) ? value : [];
  return list.map((item, i) => {
    const stop = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    const address = String(stop.address || stop.jobAddress || '').trim();
    if (!address) throw new StateError(`Stop ${i + 1} needs an address`);
    return {
      id: String(stop.id || '').trim() || randomStopId(),
      type: STOP_TYPES.includes(stop.type) ? stop.type : 'stop',
      address,
      scheduledDate: String(stop.scheduledDate || ''),
      scheduledTime: String(stop.scheduledTime || ''),
      notes: String(stop.notes || '').slice(0, 2000),
      completedAt: stop.completedAt ? String(stop.completedAt) : '',
      completedBy: stop.completedBy ? String(stop.completedBy).slice(0, 120) : ''
    };
  });
}
// Legacy single pickup/destination fields stay in sync so the dispatcher board,
// GHL sync, and anything else reading them keep working once stops are in use.
function deriveRouteEnds(data) {
  const stops = Array.isArray(data.stops) ? data.stops : [];
  if (!stops.length) return;
  const pickup = stops.find(s => s.type === 'pickup') || stops[0];
  const last = stops[stops.length - 1];
  data.pickupAddress = pickup.address;
  data.destinationAddress = last.address;
  data.deliveryAddress = last.address;
}
export function normalizePayload(input) {
  const parse = value => {
    for (let n = 0; n < 3 && typeof value === 'string'; n++) {
      try { value = JSON.parse(value); } catch { break; }
    }
    return value;
  };
  const parsed = parse(input);
  if (!parsed || typeof parsed !== 'object') throw new StateError('JSON object required');
  if (Array.isArray(parsed)) return Object.assign({}, ...parsed.map(parse).filter(x => x && typeof x === 'object' && !Array.isArray(x)));
  const embedded = Object.entries(parsed).filter(([k]) => /^\d+$/.test(k)).map(([, v]) => parse(v)).filter(x => x && typeof x === 'object' && !Array.isArray(x));
  return { ...Object.assign({}, ...embedded), ...Object.fromEntries(Object.entries(parsed).filter(([k]) => !/^\d+$/.test(k))) };
}
export function normalizeCrew(value) {
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); if (Array.isArray(parsed)) value = parsed; } catch { /* legacy names */ }
    if (typeof value === 'string') value = value.split(';');
  }
  const result = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!item) continue;
    const worker = typeof item === 'string' ? { name: item } : item;
    const normalized = {
      id: String(worker.id || worker.contactId || ''),
      name: String(worker.name || worker.workerName || '').replace(/^[\s"'`;,:]+|[\s"'`;,:]+$/g, '').replace(/\s+/g, ' ').trim(),
      phone: String(worker.phone || worker.workerPhone || ''),
      ...(worker.workerTimes && typeof worker.workerTimes === 'object' ? { workerTimes: { ...Object.fromEntries(TIMES.map(k => [k, String(worker.workerTimes[k] || '')])), customTime: worker.workerTimes.customTime === true } } : {}),
      ...(['default', 'now', 'custom'].includes(worker.textAtMode) ? { textAtMode: worker.textAtMode, textAt: String(worker.textAt || '') } : {}),
      ...(typeof worker.dontText === 'boolean' ? { dontText: worker.dontText } : {})
    };
    if (normalized.name && !matchWorker(result, normalized)) result.push(normalized);
  }
  return result;
}
const workerOf = e => ({ id: String(e?.workerId || ''), name: String(e?.workerName || ''), phone: String(e?.workerPhone || '') });
const sameWorker = (a, b) => identityRank(a, b) > 0;
function dateTime(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time || '')) throw new StateError('A valid date and time are required');
  const parsed = new Date(`${date}T${time}:00Z`);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) throw new StateError('Invalid calendar date');
  return +parsed;
}
function validateDetails(patch) {
  if (has(patch, 'monetaryValue') && patch.monetaryValue !== null && patch.monetaryValue !== '') {
    const n = Number(patch.monetaryValue);
    if (!Number.isFinite(n) || n < 0) throw new StateError('Job value must be a nonnegative number');
    patch.monetaryValue = n;
  }
  if (has(patch, 'crewSize') && (!Number.isInteger(Number(patch.crewSize)) || Number(patch.crewSize) < 1 || Number(patch.crewSize) > 100)) throw new StateError('Invalid crew size');
  return patch;
}
export function checkVersion(current, input) {
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) throw new StateError('Refresh this dashboard before saving (version required)', 428);
  if (input.expectedVersion !== Number(current?.version || 0)) throw new StateError('Another dispatcher changed this record. Refresh and review before saving again.', 409);
}
// A job marked Completed/Cancelled on the board refuses edits until it is reopened.
// GHL can still show it as an active job (the Make stage update failed, it was moved
// back in GHL, or it sits in a pipeline the board doesn't filter by stage), so the
// board shows a Reopen job button on its row.
export const CLOSED_JOB_MESSAGE = 'This job is closed: it was marked Completed or Cancelled on the board. Click Reopen job on its row, then try again.';
const eodNumber = (v, max) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.round(n * 100) / 100) : 0; };
const eodTime = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : '';
function eodSummary(s, by, rates) {
  const summary = {
    submittedAt: new Date().toISOString(), submittedBy: String(by || '').slice(0, 120),
    jobName: String(s.jobName || '').slice(0, 200),
    reportTime: eodTime(s.reportTime), reportEndTime: eodTime(s.reportEndTime),
    crew: (Array.isArray(s.crew) ? s.crew : []).slice(0, 60).map(w => ({ name: String(w?.name || '').slice(0, 120), hours: eodNumber(w?.hours, 24), sentHome: w?.sentHome === true })).filter(w => w.name),
    totalCrewHours: eodNumber(s.totalCrewHours, 2000), truckLoads: Math.round(eodNumber(s.truckLoads, 1000)), totalJobCost: eodNumber(s.totalJobCost, 1e8)
  };
  // Job cost tally: recalculated here from the sheet's crew hours, dumpsters,
  // equipment rental and material lines (see lib/job-cost.mjs).
  if (s.cost && typeof s.cost === 'object') summary.cost = sheetCost(s.cost, summary.crew, normalizeRates(rates));
  return summary;
}
export function mutateJob(current, input, context = {}) {
  const action = input.action || 'patch';
  const data = { ...(current?.data || {}) };
  let active = current?.active ?? true;
  if (!active && !['complete', 'cancel', 'reopen', 'add_job_cost', 'remove_job_cost'].includes(action)) throw new StateError(CLOSED_JOB_MESSAGE, 409);
  switch (action) {
    case 'create':
    case 'import':
      if (current) throw new StateError('This job already has shared state; import will not overwrite it.', 409);
      Object.assign(data, validateDetails(pick(input, [...TIMES, ...DETAILS, 'jobType', 'pipelineId', 'comeback', 'comebackOfJobId', 'comebackOfJobName'])));
      data.crew = normalizeCrew(input.crew ?? input.assignedWorkers ?? []);
      applyNight(data, input);
      active = input.active !== false && input.active !== 'false';
      break;
    case 'save_times': {
      if (context.contract || data.jobType === 'contract') {
        if (!data.projectConfiguredAt) throw new StateError('Configure this project and save its details before locking times.', 409);
      }
      const start = dateTime(input.reportDate, input.reportTime);
      const end = dateTime(input.reportEndDate, input.reportEndTime);
      if (end <= start) throw new StateError('End time must be after start time');
      Object.assign(data, pick(input, TIMES));
      data.timesFirstLockedAt ||= new Date().toISOString();
      applyNight(data, input);
      if (Array.isArray(data.crew)) data.crew = data.crew.map(w => w?.workerTimes ? { ...w, workerTimes: effectiveWorkerTimes(data, w) } : w);
      break;
    }
    case 'update_details':
      Object.assign(data, validateDetails(pick(input, DETAILS))); applyNight(data, input);
      if (context.contract || data.jobType === 'contract') data.projectConfiguredAt ||= new Date().toISOString();
      break;
    case 'assign': {
      if ((context.contract || data.jobType === 'contract') && !context.scheduleReady) throw new StateError('Save the Project Schedule (a start date and at least one phase) before assigning crew.', 409);
      if (!Array.isArray(input.crewChanges)) throw new StateError('Refresh the dashboard: crew changes must be sent as additions, not a snapshot.', 428);
      const additions = normalizeCrew(input.crewChanges);
      if (!additions.length) throw new StateError('At least one named worker is required');
      // A job whose times live only in GHL (never saved on the board): keep the times the
      // board showed and sent with the assign, so the server knows the job's date. Without
      // this the crew runs waited forever and no schedule text went out. Times already saved,
      // or cleared on purpose (Unschedule / EOD reset), are never touched.
      if (!has(data, 'reportDate') && /^\d{4}-\d{2}-\d{2}$/.test(String(input.reportDate || ''))) {
        for (const k of TIMES) data[k] = String(input[k] || '');
        if (!data.reportEndDate && data.reportEndTime) data.reportEndDate = data.reportDate;
        applyNight(data, input);
      }
      const crew = normalizeCrew(data.crew);
      for (const addition of additions) {
        const existing = matchWorker(crew, addition);
        if (!addition.workerTimes && data.reportDate) addition.workerTimes = effectiveWorkerTimes(data, existing);
        if (existing) Object.assign(existing, addition, { id: addition.id || existing.id, phone: addition.phone || existing.phone });
        else crew.push(addition);
      }
      data.crew = crew;
      break;
    }
    case 'remove': {
      const removals = normalizeCrew(input.removedWorkers);
      if (!removals.length) throw new StateError('Worker to remove is required');
      const crew = normalizeCrew(data.crew);
      const removed = new Set(removals.map(r => matchWorker(crew, r)));
      data.crew = crew.filter(w => !removed.has(w));
      break;
    }
    // Worker sent home: release one worker from the job and keep a record of the
    // hours dispatch picked (the hours go to Make on the worker_sent_home webhook).
    case 'send_home': {
      const [worker] = normalizeCrew(input.removedWorkers ?? [{ id: input.contactId, name: input.workerName, phone: input.workerPhone }]);
      if (!worker) throw new StateError('Pick the worker who was sent home');
      const hours = Number(input.hoursWorked);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 || Math.round(hours * 4) !== hours * 4) throw new StateError('Pick the hours worked (up to 24, in quarter hours)');
      const crew = normalizeCrew(data.crew);
      if (!crew.some(w => sameWorker(w, worker))) throw new StateError(`${worker.name} is not on this job anymore. Refresh the board.`, 409);
      data.crew = crew.filter(w => !sameWorker(w, worker));
      data.sentHome = [...(Array.isArray(data.sentHome) ? data.sentHome : []), {
        ...worker, hoursWorked: hours, reportDate: data.reportDate || '',
        at: new Date().toISOString(), by: String(input.sentHomeBy || '').slice(0, 120)
      }].slice(-200);
      break;
    }
    case 'begin_eod': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.date || ''))) throw new StateError('Valid EOD date required');
      // Every EOD sheet is its own send, so a job can have more than one EOD sheet
      // for the same date (no duplicate blocking). The latest request wins.
      data.eodRequests = { ...(data.eodRequests || {}), [input.date]: input.requestId };
      break;
    }
    case 'record_eod': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.date || '')) || Number.isNaN(Date.parse(input.date + 'T12:00:00Z'))) throw new StateError('Valid EOD date required');
      data.eodSubmittedDates = [...new Set([...(data.eodSubmittedDates || []), input.date])];
      // EOD Done view: a short summary of each sheet sent (crew hours, loads, cost),
      // kept by date because the reset right after clears the crew and times.
      if (input.eodSummary && typeof input.eodSummary === 'object') {
        const log = { ...(data.eodLog || {}) };
        log[input.date] = [...(Array.isArray(log[input.date]) ? log[input.date] : []), eodSummary(input.eodSummary, input.eodSubmittedBy, context.jobCostRates)].slice(-10);
        data.eodLog = Object.fromEntries(Object.entries(log).sort(([a], [b]) => a.localeCompare(b)).slice(-60));
        // Job cost by day, kept for the whole job (eodLog only keeps 60 dates).
        const day = dayCost(log[input.date]);
        if (day) data.jobCostDays = Object.fromEntries(Object.entries({ ...(data.jobCostDays || {}), [input.date]: day }).sort(([a], [b]) => a.localeCompare(b)));
      }
      break;
    }
    // Job cost window: equipment rental or material purchase added outside an EOD sheet.
    case 'add_job_cost': {
      let item;
      try { item = extraCost(input.item, input.costAddedBy, normalizeRates(context.jobCostRates)); } catch (error) { throw new StateError(error.message); }
      const extras = Array.isArray(data.jobCostExtras) ? data.jobCostExtras : [];
      if (extras.length >= 300) throw new StateError('This job has too many added costs. Remove some first.');
      if (extras.some(e => e.id === item.id)) break; // same add sent twice
      data.jobCostExtras = [...extras, item].sort((a, b) => a.date.localeCompare(b.date));
      break;
    }
    case 'remove_job_cost':
      data.jobCostExtras = (Array.isArray(data.jobCostExtras) ? data.jobCostExtras : []).filter(e => e.id !== String(input.costId || ''));
      break;
    case 'reset_dispatch': Object.assign(data, emptyTimes(), { crew: [] }); break;
    case 'complete': case 'cancel':
      if (action === 'complete' && input.requiredEodDate && !(data.eodSubmittedDates || []).includes(input.requiredEodDate)) throw new StateError('Complete today’s EOD sheet before marking this job completed.', 409);
      Object.assign(data, { status: action === 'complete' ? 'completed' : 'cancelled', crew: [], closedAt: new Date().toISOString(), closedBy: String(input.closedBy || '').slice(0, 120) });
      // Name, client and value as they were at close, for the Completed tab once GHL drops the job.
      if (input.jobAddress) data.closedJobName = String(input.jobAddress).slice(0, 200);
      if (input.clientName) data.closedClientName = String(input.clientName).slice(0, 200);
      if (input.monetaryValue !== undefined && input.monetaryValue !== null && input.monetaryValue !== '' && data.monetaryValue === undefined && Number.isFinite(Number(input.monetaryValue))) data.monetaryValue = Number(input.monetaryValue);
      active = false; break;
    // Undo a Completed/Cancelled on the board. Crew stays cleared (it was released
    // when the job closed); times and details are kept.
    case 'reopen':
      delete data.status;
      Object.assign(data, { reopenedAt: new Date().toISOString(), reopenedBy: String(input.reopenedBy || '').slice(0, 120) });
      active = true; break;
    case 'patch': Object.assign(data, validateDetails(pick(input, DETAILS))); applyNight(data, input); break;
    // Change orders: the link lives on the change order's own record; the parent
    // finds its change orders by scanning for parentJobId. Crew, times and
    // details are untouched.
    case 'link_change_order': {
      const parentJobId = String(input.parentJobId || '').trim();
      if (!parentJobId || parentJobId.length > 160) throw new StateError('Pick the parent job for this change order');
      if (input.jobId && parentJobId === String(input.jobId)) throw new StateError('A job cannot be a change order of itself');
      Object.assign(data, {
        parentJobId,
        parentJobName: String(input.parentJobName || '').slice(0, 200),
        changeOrderName: String(input.changeOrderName || data.jobAddress || '').slice(0, 200),
        changeOrderLinkedBy: String(input.linkedBy || '').slice(0, 120),
        changeOrderLinkedAt: new Date().toISOString()
      });
      break;
    }
    // Logistics assets (trucks, trailers, equipment) a crew member takes to this job.
    // assets replaces that worker's list; an empty list clears it. Board only, no webhook.
    case 'set_worker_asset': {
      const [worker] = normalizeCrew([{ id: input.contactId, name: input.workerName, phone: input.workerPhone }]);
      if (!worker) throw new StateError('Pick the worker for this asset');
      if (!normalizeCrew(data.crew).some(w => sameWorker(w, worker))) throw new StateError(`${worker.name} is not on this job anymore. Refresh the board.`, 409);
      const seen = new Set(), assets = [];
      for (const a of Array.isArray(input.assets) ? input.assets : []) {
        const assetId = String(a?.assetId || a?.id || '').trim().slice(0, 120);
        if (!assetId || seen.has(assetId)) continue;
        seen.add(assetId);
        assets.push({ assetId, assetName: String(a?.assetName || a?.name || assetId).trim().slice(0, 120) });
      }
      if (assets.length > 5) throw new StateError('Up to 5 assets per worker');
      const others = (Array.isArray(data.workerAssets) ? data.workerAssets : []).filter(e => !sameWorker(workerOf(e), worker));
      const stamp = { by: String(input.assignedBy || '').slice(0, 120), at: new Date().toISOString() };
      data.workerAssets = [...others, ...assets.map(a => ({ workerId: worker.id, workerName: worker.name, workerPhone: worker.phone, ...a, ...stamp }))];
      break;
    }
    case 'unlink_change_order':
      for (const key of ['parentJobId', 'parentJobName', 'changeOrderName', 'changeOrderLinkedBy', 'changeOrderLinkedAt']) delete data[key];
      break;
    default: throw new StateError('Unsupported job action');
  }
  // The board sends jobAddress (job.name, the GHL opportunity name) on assign, remove,
  // send home, reopen and close as well. Keep the saved copy current from any of them,
  // so the field app clock webhook and server sends always have it.
  // A worker's assets leave with the worker (remove, send home, reset, complete, cancel).
  if (Array.isArray(data.workerAssets)) {
    const crew = normalizeCrew(data.crew);
    data.workerAssets = data.workerAssets.filter(e => crew.some(w => sameWorker(w, workerOf(e))));
    if (!data.workerAssets.length) delete data.workerAssets;
  }
  const sentAddress = typeof input.jobAddress === 'string' ? input.jobAddress.trim() : '';
  if (sentAddress && !['create', 'import', 'update_details', 'patch'].includes(action)) data.jobAddress = sentAddress.slice(0, 300);
  // A Comeback earns nothing: its value is the job cost to date as a negative figure
  // (shared-state.mjs then writes the same figure to the GHL opportunity).
  if (data.comeback === true && ['record_eod', 'add_job_cost', 'remove_job_cost'].includes(action)) {
    const total = jobCostTotal(data);
    data.monetaryValue = total ? -total : 0;
  }
  return { data, active };
}
export function mutateMove(current, input) {
  const action = input.action || 'create';
  const data = { ...(current?.data || {}) };
  if (current && (data.active === false || /complete|cancel/.test(data.status || '')) && !['complete', 'cancel', 'release_asset', 'set_loads'].includes(action)) throw new StateError('This move is closed.', 409);
  // Establish identity for a GHL move with no local row. Later actions cannot reparent it.
  if (!current) Object.assign(data, pick(input, MOVE_META));
  if (['create', 'create_addon', 'import', 'update_addon', 'update_job', 'reset_dispatch'].includes(action)) Object.assign(data, validateLogisticsBooking(input));
  const setSchedule = () => {
    const date = input.scheduledDate ?? input.requestedDate ?? input.reportDate;
    const time = input.scheduledTime ?? input.requestedTime ?? input.reportTime;
    dateTime(date, time);
    Object.assign(data, { reportDate: date, reportTime: time, requestedDate: date, requestedTime: time, scheduledDate: date, scheduledTime: time });
  };
  switch (action) {
    case 'create': case 'create_addon': case 'import':
      if (current) throw new StateError('This move already exists; import will not overwrite it.', 409);
      Object.assign(data, validateDetails(pick(input, [...MOVE_DETAILS, ...MOVE_TIMES, 'driverId', 'driverName', 'driverPhone', 'assetId', 'assetName', 'assets', 'status'])));
      if (has(input, 'stops')) { data.stops = normalizeStops(input.stops); deriveRouteEnds(data); }
      data.active = input.active !== false && input.active !== 'false';
      data.status ||= 'requested';
      // A move booked with a date and time (Book Job add-ons, Book Container) comes
      // in already scheduled, so nobody has to re-save the same time on Logistics.
      if (action !== 'import' && !data.scheduledDate) {
        const date = data.requestedDate || data.reportDate, time = data.requestedTime || data.reportTime;
        let valid = false; try { dateTime(date, time); valid = true; } catch { /* no usable time: stays requested */ }
        if (valid) {
          Object.assign(data, { scheduledDate: date, scheduledTime: time, requestedDate: data.requestedDate || date, requestedTime: data.requestedTime || time, reportDate: data.reportDate || date, reportTime: data.reportTime || time });
          if (data.status === 'requested') data.status = data.driverName ? 'assigned' : 'scheduled';
        }
      }
      break;
    case 'update_schedule': setSchedule(); data.status = data.driverName ? 'assigned' : 'scheduled'; break;
    case 'update_addon': case 'update_job':
      Object.assign(data, validateDetails(pick(input, MOVE_DETAILS)));
      if (has(input, 'stops')) { data.stops = normalizeStops(input.stops); deriveRouteEnds(data); }
      setSchedule(); break;
    case 'update_stops': {
      data.stops = normalizeStops(input.stops);
      if (!data.stops.length) throw new StateError('At least one stop is required');
      deriveRouteEnds(data);
      break;
    }
    case 'toggle_stop': {
      const stopId = String(input.stopId || '').trim();
      if (!stopId) throw new StateError('stopId is required');
      const stops = Array.isArray(data.stops) ? data.stops : [];
      const index = stops.findIndex(s => s.id === stopId);
      if (index === -1) throw new StateError('Stop not found on this move', 404);
      const completed = input.completed !== false && input.completed !== 'false';
      data.stops = stops.map((s, i) => i !== index ? s : {
        ...s,
        completedAt: completed ? new Date().toISOString() : '',
        completedBy: completed ? String(input.completedBy || '').slice(0, 120) : ''
      });
      break;
    }
    // Truck loads hauled on this move (Logistics row, next to driver and vehicle).
    // Kept after the move closes so the EOD sheet and history can still read it.
    case 'set_loads': {
      const loads = Number(input.truckLoads);
      if (!Number.isInteger(loads) || loads < 0 || loads > 200) throw new StateError('Loads must be a whole number from 0 to 200');
      // The day the loads belong to, so a reset (next day) starts blank and the EOD sheet matches by date.
      const day = /^\d{4}-\d{2}-\d{2}$/.test(String(input.truckLoadsDate || '')) ? String(input.truckLoadsDate) : String(data.scheduledDate || data.requestedDate || '');
      Object.assign(data, { truckLoads: loads, truckLoadsDate: day, truckLoadsAt: new Date().toISOString(), truckLoadsBy: String(input.truckLoadsBy || '').slice(0, 120) });
      break;
    }
    case 'set_notes':
      // Dispatch notes on a Logistics move (board only; also rides along on the move's Make runs).
      Object.assign(data, { notes: String(input.notes ?? '').slice(0, 2000), notesAt: new Date().toISOString(), notesBy: String(input.notesBy || '').slice(0, 120) });
      break;
    case 'assign_driver':
      if (!String(input.driverName || '').trim()) throw new StateError('Driver is required');
      Object.assign(data, pick(input, ['driverId', 'driverName', 'driverPhone']), { status: 'assigned' }); break;
    case 'remove_driver':
      Object.assign(data, { driverId: '', driverName: '', driverPhone: '', driver: null, driver_name: '', assignedDriverName: '', assigned_driver_name: '', status: data.scheduledDate ? 'scheduled' : 'requested' }); break;
    case 'assign_asset': case 'release_asset': {
      const assetId = String(input.assetId || '').trim();
      if (!assetId) throw new StateError('Asset ID is required');
      const assets = (Array.isArray(data.assets) ? data.assets : (data.assetId ? [{ assetId: data.assetId, assetName: data.assetName }] : [])).filter(a => String(a.assetId || a.id) !== assetId);
      if (action === 'assign_asset') assets.push({ assetId, assetName: input.assetName || '', ...(input.allowShared === true ? { shared: true } : {}) });
      data.releasedAssetIds = [...new Set([...(data.releasedAssetIds || []), ...(action === 'release_asset' ? [assetId] : [])])].filter(id => action !== 'assign_asset' || id !== assetId);
      Object.assign(data, { assets, assetId: assets[0]?.assetId || '', assetName: assets[0]?.assetName || '', lowboyId: '', asset: null }); break;
    }
    case 'reset_dispatch': case 'complete': case 'cancel':
      if (action === 'reset_dispatch' && input.eodSheet === true) {
        Object.assign(data, pick(input, ['clientContact', 'scopeOfWork', 'notes', 'reportEndDate']));
        data.lastEodSheet = { ...pick(input, ['date', 'reportDate', 'reportTime', 'reportEndDate', 'clientContact', 'scopeOfWork', 'notes', 'scheduledDays', 'scheduledHours', 'overweightTons', 'documents']), submittedAt: new Date().toISOString() };
      }
      // KPI history: keep when the move was closed, what it was scheduled for,
      // and who/what ran it, before the schedule, driver and vehicles are cleared.
      if (action !== 'reset_dispatch') {
        data.closedAt = new Date().toISOString();
        if (action === 'complete') data.completedAt = data.closedAt;
        data.closedSchedule = {
          date: String(data.scheduledDate || data.requestedDate || data.reportDate || data.date || ''),
          time: String(data.scheduledTime || data.requestedTime || data.reportTime || data.time || '')
        };
        data.closedDriverName = String(data.driverName || data.assignedDriverName || '');
        data.closedAssetIds = [...new Set([...(data.assets || []).map(a => String(a.assetId || a.id)), ...(data.assetId ? [String(data.assetId)] : [])])].filter(Boolean);
        if (input.closedBy) data.closedBy = String(input.closedBy).slice(0, 120);
      }
      data.releasedAssetIds = [...new Set([...(data.releasedAssetIds || []), ...(data.assets || []).map(a => String(a.assetId || a.id)), ...(data.assetId ? [String(data.assetId)] : [])])];
      Object.assign(data, Object.fromEntries(MOVE_TIMES.map(k => [k, ''])), {
        driverId: '', driverName: '', driverPhone: '', driver: null, driver_name: '', assignedDriverName: '', assigned_driver_name: '',
        assetId: '', assetName: '', assets: [], lowboyId: '', asset: null,
        status: action === 'reset_dispatch' ? 'requested' : action === 'complete' ? 'completed' : 'cancelled', active: action === 'reset_dispatch'
      }); break;
    default: throw new StateError('Unsupported logistics action');
  }
  return { data };
}
