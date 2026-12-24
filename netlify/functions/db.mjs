import { getConnectionString } from "@netlify/database";
import postgres from "postgres";
import { serialSql } from "../../lib/serial-sql.mjs";
import { createHash } from "node:crypto";

let client;
let netlifyClient;
let coreClient;

// USE_CORE_STATE=true moves ALL board state (jobs, moves, polling feed, logs, ...) from
// Netlify Database to the shared Supabase database (CORE_DB_URL, role app_dispatch, schema
// "dispatch"). Anything else keeps Netlify Database exactly as before.
export const coreStateOn = () => process.env.USE_CORE_STATE === 'true';

// Netlify Database. Kept reachable when core storage is on so the backfill can read from it.
export function netlifyDb() {
  return netlifyClient ||= postgres(getConnectionString(), { max: 2, idle_timeout: 20, connect_timeout: 10 });
}

// Supabase core database through the transaction pooler (port 6543): no prepared statements.
// Tables live in schema "dispatch"; the app_dispatch role's search_path must start with it
// (supabase/001-dispatch-schema.sql), because a pooler cannot take per-connection settings.
export function coreDb() {
  if (!coreClient) {
    const url = process.env.CORE_DB_URL;
    if (!url) throw new Error('CORE_DB_URL is missing (core state needs it)');
    // Queue reads and writes without disabling the driver's transaction reservation.
    coreClient = serialSql(postgres(url, { max: 2, prepare: false, max_pipeline: 1, idle_timeout: 20, connect_timeout: 10 }));
  }
  return coreClient;
}

export function db() {
  if (!client) client = coreStateOn() ? coreDb() : netlifyDb();
  return client;
}

// Schema setup, cheap on cold starts (saves Netlify compute):
// every function used to run the whole create/alter list below on its first
// call. Now one quick read checks the stored schema version and the full list
// only runs when createSchema itself has changed. The version is a hash of
// createSchema's own source, so editing it (new table, new column, new
// migration) automatically triggers one full run on the next deploy -- no
// version number to remember to bump.
const SCHEMA_VERSION_KEY = 'schema:version';
let schemaVersion;
const currentSchemaVersion = () => schemaVersion ||= createHash('sha256').update(createSchema.toString()).digest('hex').slice(0, 16);
let schemaReady;
export function ensureSchema(sql) {
  if (!schemaReady) schemaReady = ensureSchemaFor(sql).catch(error => { schemaReady = undefined; throw error; });
  return schemaReady;
}
// Not memoized: the backfill prepares a second database (the core target) with it.
export async function ensureSchemaFor(sql, core = sql === coreClient) {
  if (core) await assertDispatchSchema(sql);
  await checkOrCreateSchema(sql);
}
// Tables must land in schema "dispatch", never in the shared core database's public schema.
export async function assertDispatchSchema(sql) {
  const [row] = await sql`select current_schemas(false) as schemas`;
  const schemas = Array.isArray(row?.schemas) ? row.schemas : String(row?.schemas || '').replace(/[{}]/g, '').split(',');
  if (schemas[0] !== 'dispatch') throw new Error('Core database search_path must start with "dispatch". Run supabase/001-dispatch-schema.sql as the database owner first.');
}
async function checkOrCreateSchema(sql) {
  try {
    const [row] = await sql`select value from dispatch_settings where key = ${SCHEMA_VERSION_KEY}`;
    const version = currentSchemaVersion();
    if (row && (row.value === version || row.value === JSON.stringify(version))) return;
  } catch { /* first run: dispatch_settings doesn't exist yet */ }
  await createSchema(sql);
  await sql`insert into dispatch_settings (key, value, updated_by) values (${SCHEMA_VERSION_KEY}, ${JSON.stringify(currentSchemaVersion())}::jsonb, 'deploy')
    on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`;
}
async function createSchema(sql) {
  await sql.begin(async sql => {
  await sql`select pg_advisory_xact_lock(824291001)`;
  await sql`create table if not exists logistics_documents (id text primary key, name text not null, mime_type text not null, content_base64 text not null, created_at timestamptz not null default now())`;
  await sql`
    create table if not exists job_shared_state (
      job_id text primary key,
      data jsonb not null default '{}'::jsonb,
      active boolean not null default true,
      updated_at timestamptz not null default now()
    )
  `;
  await sql`
    create index if not exists job_shared_state_active_idx
    on job_shared_state (active)
  `;

  await sql`alter table job_shared_state add column if not exists version integer not null default 1`;
  // Poll and board reads filter / sort on updated_at and on the parent job id.
  await sql`create index if not exists job_shared_state_updated_idx on job_shared_state (updated_at desc)`;
  await sql`create index if not exists job_shared_state_parent_idx on job_shared_state ((data->>'parentJobId'))`;
  await sql`create table if not exists logistics_move_state (
    move_id text primary key, data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(), version integer not null default 1
  )`;
  await sql`alter table logistics_move_state add column if not exists version integer not null default 1`;
  await sql`create index if not exists logistics_move_state_updated_idx on logistics_move_state (updated_at desc)`;
  await sql`create table if not exists dispatch_requests (
    request_id text primary key, fingerprint text not null, result jsonb not null,
    created_at timestamptz not null default now()
  )`;
  await sql`create table if not exists dispatch_crm_sync (
    job_id text primary key, pending boolean not null default true, last_error text,
    updated_at timestamptz not null default now()
  )`;
  // Completed job log rows pushed from Make (POST /api/job-log), read by EOD Done.
  await sql`create table if not exists dispatch_job_log (
    row_key text primary key, day text not null, data jsonb not null, updated_at timestamptz not null default now()
  )`;
  await sql`create index if not exists dispatch_job_log_day on dispatch_job_log (day)`;
  // PDFs Make attaches to job log rows (EOD sheet / job costing PDF).
  await sql`create table if not exists dispatch_job_log_pdf (
    id text primary key, match_key text unique not null, job_id text not null default '', action text not null default '',
    day text not null default '', event_id text not null default '', name text not null, content_base64 text not null,
    updated_at timestamptz not null default now()
  )`;
  await sql`create index if not exists dispatch_job_log_pdf_day on dispatch_job_log_pdf (day)`;
  // Daily Job Log documents edited on the board (EOD Done > Completed job log).
  await sql`create table if not exists dispatch_job_log_doc (
    doc_id text primary key, data jsonb not null, updated_by text not null default '', updated_at timestamptz not null default now(),
    generated_at timestamptz, generated_by text not null default ''
  )`;
  await sql`create table if not exists dispatch_roster_cache (
    kind text primary key, data jsonb not null, updated_at timestamptz not null default now()
  )`;
  // Short shared cache of the GHL job list for /api/dashboard-data (Refresh skips it).
  await sql`create table if not exists dispatch_feed_cache (
    key text primary key, data jsonb not null, updated_at timestamptz not null default now()
  )`;
  await sql`create table if not exists dispatch_effects (
    effect_id text primary key, request_id text not null, kind text not null,
    fingerprint text not null, status text not null, last_error text,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now()
  )`;
  await sql`create table if not exists dispatch_creations (
    request_id text primary key, kind text not null, fingerprint text not null, payload jsonb not null,
    status text not null, opportunity_id text, result jsonb, updated_at timestamptz not null default now()
  )`;
  // "Codes" in the name is legacy -- access is now just an enabled phone/name,
  // no code required (see driver-auth.mjs). Column kept, nullable, for anyone
  // still holding a pre-upgrade row; nothing reads it anymore.
  await sql`create table if not exists dispatch_driver_codes (
    driver_key text primary key, name text not null default '', phone text not null default '',
    code text, updated_at timestamptz not null default now()
  )`;
  await sql`alter table dispatch_driver_codes alter column code drop not null`;
  // Dashboard admins (the admin list on the board). Bootstrap admins from
  // BOOTSTRAP_ADMINS are added on their first sign-in.
  await sql`create table if not exists dispatch_admins (
    user_id text primary key, name text not null default '', email text not null default '',
    added_by text not null default '', created_at timestamptz not null default now()
  )`;
  // Profile type for people who are not admins: 'user' (dispatcher, the default for
  // anyone not listed), 'viewer' (read only) or 'blocked' (no access, senior admins only).
  // Admins and senior admins are decided by dispatch_admins / BOOTSTRAP_ADMINS.
  await sql`create table if not exists dispatch_user_roles (
    user_id text primary key, name text not null default '', email text not null default '',
    role text not null default 'user' check (role in ('user', 'viewer', 'blocked')),
    set_by text not null default '', updated_at timestamptz not null default now()
  )`;
  // Workers an admin added by GHL contact search (not on the Make roster).
  // Merged into the crew and driver pickers and the Field App Access list.
  await sql`create table if not exists dispatch_manual_workers (
    contact_id text primary key, name text not null, phone text not null default '',
    email text not null default '', is_labor boolean not null default true, is_driver boolean not null default false,
    added_by text not null default '', created_at timestamptz not null default now()
  )`;
  // Workers (crew and/or drivers) an admin removed from the board. Hidden only
  // on the board; nothing changes in GHL or the Make rosters. Restorable.
  await sql`create table if not exists dispatch_hidden_workers (
    worker_key text primary key, role text not null default 'labor', name text not null default '',
    phone text not null default '', contact_id text not null default '', hidden_by text not null default '',
    created_at timestamptz not null default now()
  )`;
  // Each worker's GHL Temperature custom field, cached so the board doesn't hit
  // GHL for every worker on every load. Refreshed by /api/worker-temperatures.
  await sql`create table if not exists dispatch_worker_temperature (
    contact_id text primary key, value text not null default '', fetched_at timestamptz not null default now()
  )`;
  // Senior admin tools (1.8): activity log, send history, settings, and the
  // payload kept on each Make workflow so a failed one can be retried.
  await sql`create table if not exists dispatch_activity (
    id bigserial primary key, at timestamptz not null default now(), actor_id text not null default '',
    actor_name text not null default '', action text not null, target text not null default '', detail jsonb not null default '{}'::jsonb
  )`;
  await sql`create index if not exists dispatch_activity_at_idx on dispatch_activity (at desc)`;
  await sql`create table if not exists dispatch_send_log (
    id bigserial primary key, at timestamptz not null default now(), kind text not null, job_id text not null default '',
    job_name text not null default '', file_name text not null default '', status text not null, detail text not null default ''
  )`;
  await sql`create index if not exists dispatch_send_log_job_idx on dispatch_send_log (job_id, at desc)`;
  await sql`create table if not exists dispatch_settings (
    key text primary key, value jsonb not null, updated_by text not null default '', updated_at timestamptz not null default now()
  )`;
  // Attendance strikes: one row per event. Rows are never deleted
  // (a mistake is voided), so each employee keeps their full history past the 90 day reset.
  await sql`create table if not exists attendance_events (
    id bigserial primary key, worker_key text not null, worker_name text not null default '', worker_phone text not null default '',
    event_type text not null, event_date date not null, note text not null default '',
    created_by text not null default '', created_at timestamptz not null default now(),
    voided_at timestamptz, voided_by text not null default ''
  )`;
  // Automatic events (lib/attendance-auto.mjs). auto_key is unique even once voided, so an excused
  // or reclassified event is never logged again by the next sweep.
  await sql`alter table attendance_events add column if not exists source text not null default 'manual'`;
  await sql`alter table attendance_events add column if not exists auto_key text`;
  await sql`alter table attendance_events add column if not exists job_id text not null default ''`;
  await sql`alter table attendance_events add column if not exists job_name text not null default ''`;
  await sql`alter table attendance_events add column if not exists detail text not null default ''`;
  await sql`alter table attendance_events add column if not exists original_type text`;
  await sql`alter table attendance_events add column if not exists other_strikes smallint check (other_strikes between 0 and 3)`;
  await sql`alter table attendance_events add column if not exists void_reason text not null default ''`;
  await sql`create unique index if not exists attendance_events_auto_key on attendance_events (auto_key) where auto_key is not null`;
  // Notes dispatch keeps on an employee (Admin > Employee stats). Deleting one hides it; the row stays.
  await sql`create table if not exists attendance_notes (
    id bigserial primary key, worker_key text not null, worker_name text not null default '', worker_phone text not null default '',
    note text not null, created_by text not null default '', created_at timestamptz not null default now(),
    deleted_at timestamptz, deleted_by text not null default ''
  )`;
  await sql`create index if not exists attendance_notes_worker_idx on attendance_notes (worker_key, created_at desc)`;
  await sql`create index if not exists attendance_events_worker_idx on attendance_events (worker_key, event_date desc)`;
  await sql`alter table dispatch_effects add column if not exists payload jsonb`;
  // Held sends (undo window on Completed/Cancelled): status 'scheduled' until due_at, or 'cancelled' by Undo.
  await sql`alter table dispatch_effects add column if not exists due_at timestamptz`;
  await sql`alter table dispatch_effects add column if not exists send_at timestamptz`;
  // One-time (Jesse, 1.8): acknowledge every Make/GHL problem that existed before
  // this deploy so the senior admin problems list starts clean.
  const [acked] = await sql`select 1 as ok from dispatch_settings where key = 'migration:ack-problems-1.8'`;
  if (!acked) {
    await sql`update dispatch_effects set status = 'confirmed', last_error = 'Acknowledged when 1.8 was deployed', updated_at = now() where status <> 'confirmed'`;
    await sql`update dispatch_crm_sync set pending = false, last_error = 'Acknowledged when 1.8 was deployed', updated_at = now() where pending = true`;
    await sql`insert into dispatch_settings (key, value, updated_by) values ('migration:ack-problems-1.8', 'true'::jsonb, 'deploy') on conflict (key) do nothing`;
  }
  // KPI dashboard: one row per job per worked day, captured before Complete EOD
  // Sheet (reset_dispatch) or Completed clears the day's times and crew.
  await sql`create table if not exists job_day_log (
    job_id text not null, report_date text not null, data jsonb not null default '{}'::jsonb,
    source text not null default '', logged_at timestamptz not null default now(),
    primary key (job_id, report_date)
  )`;
  await sql`create index if not exists job_day_log_date_idx on job_day_log (report_date)`;
  // KPI dashboard: one row per logistics run (a move's day, closed by the
  // driver-log Reset day or by Complete), captured before the schedule,
  // driver and vehicles are cleared. Unschedule is not a run and isn't logged.
  await sql`create table if not exists move_run_log (
    move_id text not null, run_date text not null, movement_type text not null default '',
    data jsonb not null default '{}'::jsonb, source text not null default '', logged_at timestamptz not null default now(),
    primary key (move_id, run_date, movement_type)
  )`;
  // Project Schedules for Contract (Demo) jobs: the sheet's inputs, shared by
  // every dispatcher, plus when it was last sent to Make as a PDF.
  await sql`create table if not exists project_schedules (
    job_id text primary key, data jsonb not null default '{}'::jsonb,
    version integer not null default 1, sent_at timestamptz, sent_file text,
    updated_at timestamptz not null default now()
  )`;
  // Field app clock in / clock out (lib/field-clock.mjs). One row per shift.
  // At most one open shift per worker (the partial unique index).
  await sql`create table if not exists field_shifts (
    id text primary key, worker_key text not null, worker_name text not null default '', worker_phone text not null default '',
    job_id text not null, job_address text not null default '', client_name text not null default '', job_scope text not null default '',
    clock_in jsonb not null, clock_out jsonb, last_loc jsonb, trail jsonb not null default '[]'::jsonb, summary jsonb,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now()
  )`;
  await sql`alter table field_shifts add column if not exists signature text`;
  await sql`create unique index if not exists field_shifts_one_open on field_shifts (worker_key) where clock_out is null`;
  await sql`create index if not exists field_shifts_worker_idx on field_shifts (worker_key, created_at desc)`;
  await sql`create index if not exists field_shifts_created_idx on field_shifts (created_at)`;
  // Driver worksheet: one saved record per driver per Pacific day (autosaved draft + last send).
  await sql`create table if not exists driver_worksheet_days (
    worker_key text not null, day text not null, driver_name text not null default '', worksheet_id text not null,
    rows jsonb not null default '[]'::jsonb, saved_at timestamptz not null default now(),
    sent_at timestamptz, sent_hash text, sent_count integer not null default 0, sent_event_id text,
    primary key (worker_key, day)
  )`;
  // Driver day logs (lib/driver-day-logs.mjs): the copy the driver sent, and where it is in Slack.
  await sql`alter table driver_worksheet_days add column if not exists sent_log jsonb`;
  await sql`alter table driver_worksheet_days add column if not exists slack jsonb`;
  await sql`alter table driver_worksheet_days add column if not exists slack_hash text`;
  await sql`alter table driver_worksheet_days add column if not exists slack_error text`;
  await sql`alter table driver_worksheet_days add column if not exists slack_claimed_at timestamptz`;
  await sql`create index if not exists driver_worksheet_days_day_idx on driver_worksheet_days (day desc)`;
  // Receipt a driver uploaded for a trip. The file is in Netlify Blobs.
  await sql`create table if not exists driver_receipts (
    id text primary key, worker_key text not null, day text not null, worksheet_id text not null, row_id text not null,
    file_name text not null, mime_type text not null, size_bytes integer not null, uploaded_at timestamptz not null default now()
  )`;
  await sql`create index if not exists driver_receipts_day_idx on driver_receipts (worker_key, day)`;
  // Truck mileage photo for a route clock in (lib/truck-mileage.mjs). The file is in Netlify Blobs.
  await sql`create table if not exists truck_mileage_photos (
    shift_id text primary key, worker_key text not null, worker_name text not null default '', job_id text not null,
    mime_type text not null, size_bytes integer not null, uploaded_at timestamptz not null default now(), archived_at timestamptz
  )`;
  await sql`create index if not exists truck_mileage_photos_uploaded_idx on truck_mileage_photos (uploaded_at desc)`;
  await sql`create table if not exists time_clock_audit (
    request_id text primary key, fingerprint text not null, shift_id text not null,
    actor_id text not null, actor_name text not null, reason text not null, operation text not null,
    before_data jsonb not null, after_data jsonb not null, effect_id text, at timestamptz not null default now()
  )`;
  await sql`create index if not exists time_clock_audit_shift_idx on time_clock_audit (shift_id, at desc)`;
  // Field app sign in activity (lib/field-signins.mjs), shown under Admin > Field App Access.
  await sql`create table if not exists field_app_signins (
    id bigserial primary key, at timestamptz not null default now(), driver_key text not null default '', name text not null default '',
    phone text not null default '', ok boolean not null default false, reason text not null default '', device text not null default ''
  )`;
  await sql`create index if not exists field_app_signins_at_idx on field_app_signins (at desc)`;
  await sql`alter table dispatch_driver_codes add column if not exists last_signin_at timestamptz`;
  await sql`alter table dispatch_driver_codes add column if not exists last_seen_at timestamptz`;
  // Job map pins for clock distances, looked up once per address.
  await sql`create table if not exists job_geocode (
    job_id text primary key, address text not null, lat double precision, lng double precision, updated_at timestamptz not null default now()
  )`;
  // Job cost Google Sheet per job (netlify/functions/job-cost-sheet.mjs).
  await sql`create table if not exists job_cost_sheets (
    job_id text primary key, file_id text not null, created_by text not null default '', synced_at timestamptz, synced_by text not null default '',
    last_error text not null default '', updated_at timestamptz not null default now()
  )`;
  });
}

// This is a helper, not an endpoint, but Netlify deploys every file in this folder as a function.
// Without a default export it counts as an old Lambda style function, and the deploy fails once
// all environment variables together pass 4 KB. Keep this.
export default () => new Response('Not found', { status: 404 });
