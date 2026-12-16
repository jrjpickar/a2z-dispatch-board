// Attendance strikes (Admin > Employee stats). Stored in the board's Postgres: events in
// attendance_events, the rules in dispatch_settings under "attendanceRules".
//   GET  /api/attendance                 -> { rules, today, employees: [summary...], senior }
//   POST /api/attendance { action: "add_event", worker: { contactId, phone, name }, type, date, note, otherStrikes? }
//   POST /api/attendance { action: "void_event", id, reason }   excuse / mistake: stops counting, kept for the record
//   POST /api/attendance { action: "change_type", id, type, otherStrikes? }  manual override, including edits to Other strikes
//   POST /api/attendance { action: "add_note", key | worker, name, phone, note }   a note on an employee (any employee, events or not); stored in Netlify Blobs (lib/attendance-notes.mjs)
//   POST /api/attendance { action: "delete_note", id, key }                       hides the note, entry kept
//   POST /api/attendance { action: "run_auto" }                 check the clock now (also runs on its own, see attendance-sweep.mjs)
// Automatic events: tardies and no-shows come from the field app clock against each worker's start time
// (lib/attendance-auto.mjs). Dispatch can excuse, reclassify or add anything by hand; a sweep never undoes that.
//   POST /api/attendance { action: "save_rules", rules }    senior admins
//   POST /api/attendance { action: "preview", rules }       what-if on the real events, saves nothing
// Needs the "attendance" Admin panel (senior admins by default; a senior admin can open it to all admins).
import { db, ensureSchema } from './db.mjs';
import { json, authorizeWrite, readPayload, errorResponse } from '../../lib/http.mjs';
import { StateError } from '../../lib/state.mjs';
import { requireSenior, isBootstrapAdmin } from '../../lib/session.mjs';
import { requirePanel } from '../../lib/layout.mjs';
import { logActivity } from '../../lib/activity.mjs';
import { localToday, addDays } from '../../lib/dashboard-stats.mjs';
import { detectEvents } from '../../lib/attendance-auto.mjs';
import { cleanWorkers } from '../../lib/worker-tags.mjs';
import { listNotes, addNote, deleteNote, cleanNoteText, NOTE_KEY } from '../../lib/attendance-notes.mjs';
import { EVENT_TYPES, EVENT_LABELS, isOtherStrikes, normalizeRules, summarize } from '../../lib/attendance.mjs';

const KEY = 'attendanceRules';
// Notes live in Netlify Blobs; if Blobs can't be read the panel still opens (with the older notes) and says so.
const view = async (sql, rules, notesError) => {
  let blobNotes = [], error = notesError || '';
  try { blobNotes = await listNotes(); } catch (e) { console.error('Attendance notes unavailable', e.message); error ||= 'Notes could not be loaded right now.'; }
  return { ...(await attendanceView(sql, rules, localToday(), blobNotes)), ...(error ? { notesError: error } : {}) };
};
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(Date.parse(v + 'T00:00:00Z'));

function eventOtherStrikes({ type, otherStrikes }) {
  if (!EVENT_TYPES.includes(type)) throw new StateError('Pick Tardy, Call off, No-show, or Other.');
  if (type !== 'other') return null;
  if (!isOtherStrikes(otherStrikes)) throw new StateError('Pick 0 to 3 strikes for Other.');
  return otherStrikes;
}

async function readRules(sql) {
  const [row] = await sql`select value from dispatch_settings where key = ${KEY}`;
  return normalizeRules(row?.value);
}
export async function attendanceView(sql, rules, today = localToday(), blobNotes = []) {
  const rows = await sql`select id, worker_key as "key", worker_name as "name", worker_phone as "phone", event_type as "type",
      to_char(event_date, 'YYYY-MM-DD') as "date", note, created_by as "by", created_at as "at",
      source, detail, job_name as "jobName", original_type as "originalType", other_strikes as "otherStrikes"
    from attendance_events where voided_at is null and event_date >= ${addDays(today, -500)}::date order by event_date, id`;
  const byWorker = new Map();
  for (const r of rows) {
    const w = byWorker.get(r.key) || { key: r.key, name: r.name, phone: r.phone, events: [] };
    w.name = r.name || w.name; w.phone = r.phone || w.phone; // newest wins
    w.events.push({ id: String(r.id), type: r.type, date: r.date, note: r.note, by: r.by, at: r.at, source: r.source, detail: r.detail, jobName: r.jobName, originalType: r.originalType, otherStrikes: r.otherStrikes });
    byWorker.set(r.key, w);
  }
  const noteRows = await sql`select id, worker_key as "key", worker_name as "name", worker_phone as "phone", note, created_by as "by", created_at as "at"
    from attendance_notes where deleted_at is null order by created_at desc, id desc`;
  const allNotes = [...noteRows, ...blobNotes].sort((a, b) => String(b.at).localeCompare(String(a.at))); // old table rows and Blobs notes, newest first
  for (const n of allNotes) { // someone with notes but no events still shows up
    const w = byWorker.get(n.key) || { key: n.key, name: n.name, phone: n.phone, events: [] };
    w.name = w.name || n.name; w.phone = w.phone || n.phone;
    (w.notes ||= []).push({ id: String(n.id), note: n.note, by: n.by, at: n.at });
    byWorker.set(n.key, w);
  }
  const employees = [...byWorker.values()].map(w => ({ key: w.key, name: w.name, phone: w.phone, notes: w.notes || [], ...summarize(w.events, rules, today) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { rules, today, employees };
}


// Looks at today and yesterday's jobs and logs tardies / no-shows from the clock. Safe to run any time, any number of times.
// Kept light on the database: no work outside 5 AM to 9 PM Pacific (unless dispatch asks), each read is skipped when the
// one before it found nothing, and only events that are new (or a no-show that became a tardy) are written.
const pacificHour = now => Number(new Intl.DateTimeFormat('en-US', { timeZone: process.env.BOARD_TIME_ZONE || 'America/Los_Angeles', hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)));
const stamp = (sql, now, added) => sql`insert into dispatch_settings (key, value, updated_by) values ('attendanceSweepAt', ${sql.json({ at: new Date(now).toISOString(), added })}, 'auto')
  on conflict (key) do update set value = excluded.value, updated_at = now()`;
export async function runSweep(sql, now = Date.now(), { force = false } = {}) {
  if (!force && (pacificHour(now) < 5 || pacificHour(now) >= 21)) return { skipped: 'off hours', added: 0 };
  const rules = await readRules(sql);
  if (!rules.autoEnabled) return { skipped: 'off', added: 0 };
  const today = localToday(new Date(now));
  const days = [today, addDays(today, -1)];
  const jobs = await sql`select job_id, data from job_shared_state where active = true and data->>'reportDate' = any(${days})`;
  const withCrew = jobs.filter(j => Array.isArray(j.data?.crew) && j.data.crew.length);
  if (!withCrew.length) { await stamp(sql, now, 0); return { added: 0, checked: 0 }; }
  const shifts = await sql`select job_id, worker_key, worker_name, worker_phone, clock_in->>'at' as "clockInAt" from field_shifts
    where job_id = any(${withCrew.map(j => j.job_id)}) and created_at > now() - interval '4 days'`;
  const tracked = new Set((await sql`select phone from dispatch_driver_codes`).map(r => String(r.phone || '').replace(/\D/g, '').slice(-10)).filter(Boolean));
  const found = detectEvents({ jobs: withCrew, shifts, days, now, rules, canTrack: w => tracked.has(String(w.phone || '').replace(/\D/g, '').slice(-10)) });
  let added = 0;
  if (found.length) {
    const have = new Map((await sql`select auto_key, event_type, voided_at, original_type from attendance_events where auto_key = any(${found.map(e => e.autoKey)})`).map(r => [r.auto_key, r]));
    const fresh = found.filter(e => !have.has(e.autoKey));
    if (fresh.length) {
      await sql`insert into attendance_events ${sql(fresh.map(e => ({ worker_key: e.key, worker_name: e.name, worker_phone: e.phone, event_type: e.type, event_date: e.date, created_by: 'Auto', source: 'auto', auto_key: e.autoKey, job_id: e.jobId, job_name: e.jobName.slice(0, 200), detail: e.detail })))} on conflict (auto_key) where auto_key is not null do nothing`;
      added = fresh.length;
    }
    // A no-show who then clocked in is a tardy, unless dispatch already touched the event.
    for (const e of found) {
      const old = have.get(e.autoKey);
      if (old && !old.voided_at && !old.original_type && old.event_type === 'no_show' && e.type === 'tardy') {
        await sql`update attendance_events set event_type = 'tardy', detail = ${e.detail} where auto_key = ${e.autoKey} and source = 'auto' and voided_at is null and original_type is null and event_type = 'no_show'`;
      }
    }
  }
  if (added) await logActivity(sql, { name: 'Attendance auto check' }, `Logged ${added} attendance event${added === 1 ? '' : 's'} from the clock`);
  await stamp(sql, now, added);
  return { added, checked: found.length };
}
const SWEEP_MS = 30 * 60000; // the 15 minute timer does the real work; this only covers a timer that stopped
async function sweepIfStale(sql) {
  try {
    const [row] = await sql`select value from dispatch_settings where key = 'attendanceSweepAt'`;
    if (!row || Date.now() - Date.parse(row.value?.at) > SWEEP_MS) await runSweep(sql);
  } catch (error) { console.error('Attendance sweep failed', error.message); } // never blocks the panel
}

export default async function handler(request) {
  try {
    if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
    const sql = db(); await ensureSchema(sql);
    if (request.method === 'GET') {
      const session = await requirePanel(request, sql, 'attendance');
      await sweepIfStale(sql);
      const [last] = await sql`select value from dispatch_settings where key = 'attendanceSweepAt'`;
      return json({ lastCheck: last?.value?.at || null, ...(await view(sql, await readRules(sql))), types: EVENT_LABELS, senior: isBootstrapAdmin(session) });
    }
    await authorizeWrite(request);
    const body = await readPayload(request);
    if (body.action === 'save_rules') {
      const session = await requireSenior(request, sql);
      const rules = normalizeRules(body.rules);
      await sql`insert into dispatch_settings (key, value, updated_by, updated_at) values (${KEY}, ${sql.json(rules)}, ${session.name || ''}, now())
        on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`;
      await logActivity(sql, session, 'Changed the attendance strike rules');
      return json({ ok: true, ...(await view(sql, rules)) });
    }
    const session = await requirePanel(request, sql, 'attendance');
    if (body.action === 'preview') return json({ ok: true, ...(await view(sql, normalizeRules(body.rules))) });
    if (body.action === 'add_event') {
      const otherStrikes = eventOtherStrikes(body);
      if (!isDate(body.date)) throw new StateError('Pick the date it happened.');
      const [worker] = cleanWorkers([body.worker]);
      if (!worker) throw new StateError('Pick an employee with a GHL contact or a phone number.');
      const name = worker.name || String(body.worker?.name || '').trim().slice(0, 80);
      if (!name) throw new StateError('Pick an employee.');
      const [dup] = await sql`select id from attendance_events where worker_key = ${worker.key} and event_type = ${body.type} and event_date = ${body.date} and voided_at is null`;
      if (dup) throw new StateError(`${name} already has a ${EVENT_LABELS[body.type].toLowerCase()} on ${body.date}. Void it first if it is wrong.`, 409);
      await sql`insert into attendance_events (worker_key, worker_name, worker_phone, event_type, event_date, note, created_by, other_strikes)
        values (${worker.key}, ${name}, ${worker.phone}, ${body.type}, ${body.date}, ${String(body.note || '').trim().slice(0, 300)}, ${session.name || ''}, ${otherStrikes})`;
      await logActivity(sql, session, `Logged ${EVENT_LABELS[body.type].toLowerCase()}`, name, { date: body.date, ...(otherStrikes === null ? {} : { otherStrikes }) });
    } else if (body.action === 'void_event') {
      const id = Number(body.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new StateError('Unknown event.');
      const reason = String(body.reason || '').trim().slice(0, 300);
      const [row] = await sql`update attendance_events set voided_at = now(), voided_by = ${session.name || ''}, void_reason = ${reason} where id = ${id} and voided_at is null
        returning worker_name as name, event_type as type, to_char(event_date, 'YYYY-MM-DD') as date`;
      if (!row) throw new StateError('That event is already voided or gone.', 404);
      await logActivity(sql, session, `Voided ${EVENT_LABELS[row.type].toLowerCase()}`, row.name, { date: row.date });
    } else if (body.action === 'add_note') {
      const text = cleanNoteText(body.note);
      if (!text) throw new StateError('Type the note first.');
      const fromKey = NOTE_KEY.test(String(body.key || ''));
      const worker = fromKey ? { key: String(body.key), name: String(body.name || '').trim().slice(0, 80), phone: String(body.phone || '').slice(0, 30) } : cleanWorkers([body.worker])[0];
      if (!worker || !(worker.name || body.worker?.name)) throw new StateError('Pick an employee.');
      const name = worker.name || String(body.worker?.name || '').trim().slice(0, 80);
      await addNote({ key: worker.key, name, phone: worker.phone || '', note: text, by: session.name || '' });
      await logActivity(sql, session, 'Added an attendance note', name);
    } else if (body.action === 'delete_note') {
      if (/^\d+$/.test(String(body.id))) { // a note from before notes moved to Blobs
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id < 1) throw new StateError('Unknown note.');
        const [row] = await sql`update attendance_notes set deleted_at = now(), deleted_by = ${session.name || ''} where id = ${id} and deleted_at is null returning worker_name as name`;
        if (!row) throw new StateError('That note is already gone.', 404);
        await logActivity(sql, session, 'Deleted an attendance note', row.name);
      } else {
        const row = await deleteNote({ key: String(body.key || ''), id: String(body.id || ''), by: session.name || '' });
        await logActivity(sql, session, 'Deleted an attendance note', row.name);
      }
    } else if (body.action === 'change_type') {
      const id = Number(body.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new StateError('Unknown event.');
      const otherStrikes = eventOtherStrikes(body);
      const [row] = await sql`update attendance_events set
        original_type = case when event_type <> ${body.type} then coalesce(original_type, event_type) else original_type end,
        event_type = ${body.type}, other_strikes = ${otherStrikes}
        where id = ${id} and voided_at is null
          and (event_type <> ${body.type} or other_strikes is distinct from ${otherStrikes}::smallint)
        returning worker_name as name, to_char(event_date, 'YYYY-MM-DD') as date`;
      if (!row) throw new StateError('That event is gone or already has that type and strike count.', 404);
      await logActivity(sql, session, `Updated attendance event to ${EVENT_LABELS[body.type].toLowerCase()}`, row.name, { date: row.date, ...(otherStrikes === null ? {} : { otherStrikes }) });
    } else if (body.action === 'run_auto') {
      const result = await runSweep(sql, Date.now(), { force: true });
      return json({ ok: true, auto: result, lastCheck: new Date().toISOString(), ...(await view(sql, await readRules(sql))) });
    } else throw new StateError('Unknown action');
    return json({ ok: true, ...(await view(sql, await readRules(sql))) });
  } catch (error) { return errorResponse(error); }
}
