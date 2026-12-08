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
