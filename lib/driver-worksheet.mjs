import { driverKeyFor, normalizePhone } from './driver-token.mjs';

function rosterEntries(data) {
  if (Array.isArray(data)) return data;
  for (const key of ['drivers', 'driverRoster', 'labor', 'contacts']) {
    if (Array.isArray(data?.[key])) return data[key];
    if (Array.isArray(data?.data?.[key])) return data.data[key];
  }
  return [];
}

function driverMatches(person, identity) {
  const phone = normalizePhone(person?.phone);
  const name = person?.name || person?.fullName || person?.full_name || person?.driverName;
  if (phone) return phone.length === 10 && phone === normalizePhone(identity.phone);
  return !identity.phone && !!name && driverKeyFor({ name }) === identity.driverKey;
}

export async function canUseDriverWorksheet(sql, identity) {
  const [manual, cached, hidden] = await Promise.all([
    sql`select name, phone from dispatch_manual_workers where is_driver`,
    sql`select data from dispatch_roster_cache where kind = 'drivers'`,
    sql`select name, phone from dispatch_hidden_workers where role in ('driver', 'both')`
  ]);
  return !hidden.some(person => driverMatches(person, identity))
    && [...manual, ...rosterEntries(cached[0]?.data)].some(person => driverMatches(person, identity));
}

export const driverRoutePrefix = 'driver-route:';
export const isDriverRouteShift = jobId => typeof jobId === 'string' && jobId.startsWith(driverRoutePrefix);

export function routeClockJob(move) {
  return {
    reportDate: move.scheduledDate || move.reportDate || move.requestedDate,
    reportEndDate: move.reportEndDate,
    jobAddress: move.stops?.find(stop => stop.address)?.address || move.destinationAddress || move.deliveryAddress || move.jobAddress || '',
    clientName: move.clientName,
    scopeOfWork: move.scopeOfWork || move.notes || ''
  };
}

// One worksheet per driver per Pacific day. It covers every route shift clocked in
// that day (auto-closed shifts are left out, as the field app does).
const dayPattern = /^\d{4}-\d\d-\d\d$/;
export const worksheetEditDays = 7;

export function worksheetDay(value, today) {
  if (value === undefined || value === null || value === '') return today;
  if (typeof value !== 'string' || !dayPattern.test(value) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) return null;
  const age = (Date.parse(today + 'T00:00:00Z') - Date.parse(value + 'T00:00:00Z')) / 86400000;
  return age >= 0 && age <= worksheetEditDays ? value : null;
}

export function summarizeDay(shifts) {
  const list = (shifts || []).filter(shift => isDriverRouteShift(shift.job_id) && !shift.summary?.auto)
    .sort((a, b) => Date.parse(a.clock_in.at) - Date.parse(b.clock_in.at));
  const open = list.some(shift => !shift.clock_out);
  const ready = list.length > 0 && !open && list.every(shift => shift.signed);
  const workedMinutes = list.reduce((sum, shift) => sum + (shift.clock_out
    ? Math.max(0, Math.round((Date.parse(shift.clock_out.at) - Date.parse(shift.clock_in.at)) / 60000)) : 0), 0);
  return {
    shifts: list.map(shift => ({ id: shift.id, routeId: shift.job_id.slice(driverRoutePrefix.length), opportunityId: shift.opportunity_id || null,
      clockInAt: shift.clock_in.at, clockOutAt: shift.clock_out?.at || null, signed: !!shift.signed })),
    open, ready, workedMinutes,
    clockInAt: list[0]?.clock_in.at || null,
    clockOutAt: open || !list.length ? null : list.reduce((last, shift) => shift.clock_out.at > last ? shift.clock_out.at : last, list[0].clock_out.at)
  };
}
