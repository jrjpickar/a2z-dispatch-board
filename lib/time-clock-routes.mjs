// Routes for the board's Time Clock: what each driver on the clock was sent to do that
// day (Logistics moves and their stops) and what they logged on their worksheet.
import { pacificDay } from './field-clock.mjs';
import { normalizePhone } from './driver-token.mjs';
import { driverRoutePrefix, isDriverRouteShift } from './driver-worksheet.mjs';
import { moveRecord } from './store.mjs';

const clean = value => String(value || '').trim();
const nameOf = value => clean(value).toLowerCase();
const dayOf = value => clean(value).slice(0, 10);
const phoneOf = shift => normalizePhone(shift.worker_phone) || (/^phone:/.test(shift.worker_key) ? normalizePhone(shift.worker_key) : '');

// Closing a move clears its driver and schedule and keeps them in the closed* fields.
const driverName = move => nameOf(move.driverName) || (/complete/i.test(move.status || '') ? nameOf(move.closedDriverName) : '');
const startDay = move => dayOf(move.scheduledDate || move.reportDate || move.requestedDate || (move.closedAt && move.closedSchedule?.date));

export function moveIsOnDay(move, day) {
  const start = startDay(move), end = dayOf(move.reportEndDate) || start;
  if (start && start <= day && day <= end) return true;
  return (Array.isArray(move.stops) ? move.stops : []).some(stop => dayOf(stop.scheduledDate) === day
    || (Number.isFinite(Date.parse(stop.completedAt)) && pacificDay(stop.completedAt) === day));
}

function routeView(move, clocked) {
  const legacy = move.destinationAddress || move.deliveryAddress || move.jobAddress || '';
  const stops = Array.isArray(move.stops) && move.stops.length ? move.stops : legacy ? [{ type: 'delivery', address: legacy }] : [];
  return {
    moveId: move.moveId, clocked, status: move.status || '', clientName: move.clientName || '',
    equipment: move.equipment || '', movementType: move.movementType || '',
    assetName: move.assetName || (Array.isArray(move.assets) ? move.assets.map(a => a.assetName).filter(Boolean).join(', ') : ''),
    scheduledTime: move.scheduledTime || move.reportTime || move.requestedTime || (move.closedAt && move.closedSchedule?.time) || '',
    stops: stops.map(s => ({ type: s.type || 'stop', address: s.address || '', scheduledDate: s.scheduledDate || '', scheduledTime: s.scheduledTime || '', completedAt: s.completedAt || '' }))
  };
}

// No dump fees or payment methods: every board user can open the Time Clock.
const worksheetView = record => ({
  savedAt: record.saved_at, sentAt: record.sent_at || null,
  rows: (record.rows || []).filter(row => row.address || row.customer || row.containerType || row.completed || row.receiptIds?.length)
    .map(row => ({ action: row.action || '', address: row.address || '', customer: row.customer || '', containerType: row.containerType || '',
      tons: row.tons ?? '', checkNumber: row.checkNumber || '', completed: row.completed === true, unscheduled: row.unscheduled === true, receipts: row.receiptIds?.length || 0 }))
});

// shifts: field_shifts rows. Returns { [worker_key]: { routes, worksheet } } for workers with either.
export function driverDays(shifts, moves, worksheets, day) {
  const people = new Map();
  for (const shift of shifts) {
    const person = people.get(shift.worker_key) || { key: shift.worker_key, phone: '', name: nameOf(shift.worker_name), clocked: new Set() };
    person.phone ||= phoneOf(shift);
    if (isDriverRouteShift(shift.job_id)) person.clocked.add(shift.job_id.slice(driverRoutePrefix.length));
    people.set(shift.worker_key, person);
  }
  const phonesByName = new Map();
  for (const p of people.values()) if (p.name) phonesByName.set(p.name, (phonesByName.get(p.name) || new Set()).add(p.phone || p.key));
  const uniqueName = p => !!p.name && phonesByName.get(p.name).size === 1; // two workers with one name are never merged
  const drives = (p, move) => {
    const phone = normalizePhone(move.driverPhone);
    return phone && p.phone ? phone === p.phone : uniqueName(p) && driverName(move) === p.name;
  };
  const out = {};
  for (const p of people.values()) {
    const routes = moves.filter(m => p.clocked.has(String(m.moveId)) || (!/cancel/i.test(m.status || '') && drives(p, m) && moveIsOnDay(m, day)))
      .map(m => routeView(m, p.clocked.has(String(m.moveId))))
      .sort((a, b) => (a.scheduledTime || '99').localeCompare(b.scheduledTime || '99'));
    const mine = worksheets.filter(w => w.worker_key === p.key || (p.phone && w.worker_key === 'phone:' + p.phone) || (uniqueName(p) && w.worker_key === 'name:' + p.name))
      .map(worksheetView).filter(w => w.rows.length);
    const worksheet = mine.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt))[0] || null;
    if (routes.length || worksheet) out[p.key] = { routes, worksheet };
  }
  return out;
}

export async function loadDriverDays(sql, shifts, day) {
  if (!shifts.length) return {};
  const ids = shifts.filter(s => isDriverRouteShift(s.job_id)).map(s => s.job_id.slice(driverRoutePrefix.length));
  const phones = [...new Set(shifts.map(phoneOf).filter(Boolean))];
  const names = [...new Set(shifts.map(s => nameOf(s.worker_name)).filter(Boolean))];
  const keys = [...new Set([...shifts.map(s => s.worker_key), ...phones.map(p => 'phone:' + p), ...names.map(n => 'name:' + n)])];
  const [moves, worksheets] = await Promise.all([
    sql`select * from logistics_move_state where move_id = any(${ids})
      or right(regexp_replace(coalesce(data->>'driverPhone', ''), '\\D', '', 'g'), 10) = any(${phones})
      or lower(btrim(coalesce(data->>'driverName', ''))) = any(${names})
      or lower(btrim(coalesce(data->>'closedDriverName', ''))) = any(${names})`,
    sql`select worker_key, rows, saved_at, sent_at from driver_worksheet_days where day = ${day} and worker_key = any(${keys})`
  ]);
  const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
  return driverDays(shifts, moves.map(row => moveRecord({ ...row, data: parse(row.data) })), worksheets.map(w => ({ ...w, rows: parse(w.rows) })), day);
}
