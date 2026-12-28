import { randomUUID } from 'node:crypto';
import { cleanReading, cleanSummary, cleanSignature, hoursBetween, clockRules, geocode } from './field-clock.mjs';
import { verifySession } from './session.mjs';
import { workflows, serverWorkflows, webhookUrl } from './effects.mjs';
import { ghl } from './ghl.mjs';
// fix: one plain next step shown on the Health page when a check is not passing.
const result = (status, detail, fix = '') => (fix && status !== 'pass' ? { status, detail, fix } : { status, detail });
const count = rows => Number(rows[0]?.n || 0);
export const CHECKS = [
  ['database', 'Database connection', 'Read the server clock. Check database connection settings if this fails.'],
  ['schema', 'Required tables and columns', 'Read each app table, including time-clock audit. A failed schema needs a successful deploy/migration.'],
  ['transaction', 'Database write and rollback', 'Insert a diagnostic record inside a transaction and verify rollback. No test record remains.'],
  ['config', 'Authentication and integration settings', 'Check required settings and webhook URLs without showing credentials.'],
  ['effects', 'Make / SMS delivery queue', 'Count unconfirmed sends and overdue scheduled sends. Review Admin > Make / GHL problems before retrying.'],
  ['crm', 'GHL synchronization', 'Count pending and failed CRM updates. Check GHL access and retry from Admin.'],
  ['feeds', 'Feed and roster caches', 'Check cache age. Old caches can mean an idle board or an upstream failure. Refresh the board to confirm.'],
  ['clocks', 'Clock and location integrity', 'Find invalid times, duplicate open clocks, long shifts, missing pins and stale phone locations.'],
  ['signins', 'Field app sign-in failures', 'Count refused sign-ins in the past 24 hours. Check worker access and login codes in Admin.'],
  ['selftest', 'Clock validation failure tests', 'Exercise missing GPS, rough GPS, missing summary/signature, missing consent, overtime and elapsed hours using synthetic data.'],
  ['sms', 'Live SMS provider read', 'Read Twilio account status without sending an SMS. Checks account credentials and connectivity.'],
  ['geocoder', 'Live address lookup', 'Look up a fixed public US address without saving a job pin. Checks configured geocoding providers.'],
  ['ghl', 'Live GHL read', 'Read GHL location details. This checks connectivity and authorization without sending a message or changing a record.']
].map(([id, title, help]) => ({ id, title, help }));
export const DEFAULT_CHECKS = CHECKS.filter(c => !['ghl', 'sms', 'geocoder'].includes(c.id)).map(c => c.id);
const TABLES = ['job_shared_state', 'logistics_move_state', 'dispatch_requests', 'dispatch_effects', 'dispatch_crm_sync', 'dispatch_driver_codes', 'dispatch_admins', 'dispatch_user_roles', 'dispatch_settings', 'dispatch_activity', 'dispatch_send_log', 'dispatch_roster_cache', 'dispatch_feed_cache', 'dispatch_creations', 'dispatch_job_log', 'project_schedules', 'field_shifts', 'time_clock_audit', 'field_app_signins', 'job_geocode', 'job_cost_sheets', 'attendance_events'];
export async function runCheck(id, sql) {
  if (id === 'database') { await sql`select now()`; return result('pass', 'Database answered.'); }
  if (id === 'schema') {
    // The identifiers are a fixed internal allowlist, never user input.
    for (const table of TABLES) await sql.unsafe(`select * from ${table} limit 0`);
    await sql`select clock_in, clock_out, signature from field_shifts limit 0`;
    await sql`select payload, due_at, send_at from dispatch_effects limit 0`;
    return result('pass', `${TABLES.length} required tables and critical clock/queue columns readable.`);
  }
  if (id === 'transaction') {
    const token = 'health-' + randomUUID(), rollback = new Error('health rollback');
    try { await sql.begin(async tx => {
      await tx`insert into dispatch_activity (actor_id, actor_name, action, target, detail) values ('health', 'Health test', 'rollback test', ${token}, '{}'::jsonb)`;
      if (count(await tx`select count(*) as n from dispatch_activity where target = ${token}`) !== 1) throw new Error('write unavailable');
      throw rollback;
    }); } catch (e) { if (e !== rollback) throw e; }
    if (count(await sql`select count(*) as n from dispatch_activity where target = ${token}`)) throw new Error('rollback failed');
    return result('pass', 'Write, read-back and rollback passed. No diagnostic record remains.');
  }
  if (id === 'config') {
    const missing = [];
    if (!(process.env.SESSION_SECRET || process.env.DRIVER_TOKEN_SECRET)) missing.push('session signing secret');
    if (!process.env.DRIVER_TOKEN_SECRET) missing.push('field app signing secret');
    for (const key of ['GHL_API_TOKEN', 'GHL_APP_SHARED_SECRET', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']) if (!process.env[key]) missing.push(key);
    if (!(process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_MESSAGING_SERVICE_SID)) missing.push('Twilio sender');
    if (process.env.USE_CORE_STATE === 'true' && !process.env.CORE_DB_URL) missing.push('core database connection');
    if (!process.env.SLACK_BOT_TOKEN_3) missing.push('SLACK_BOT_TOKEN_3 (container posts)');
    const urls = Object.keys(workflows).filter(k => !serverWorkflows.includes(k)).filter(k => { try { return new URL(webhookUrl(k)).protocol !== 'https:'; } catch { return true; } });
    const warnings = [...missing.map(k => `${k} missing`), ...urls.map(k => `${k} webhook missing or not HTTPS`)];
    if (String(process.env.API_AUTH_ENFORCE).toLowerCase() === 'off') warnings.push('API authentication enforcement is off');
    if (clockRules().near < clockRules().onsite) warnings.push('Near-site threshold is below on-site threshold');
    return result(warnings.length ? 'warn' : 'pass', warnings.join('; ') || 'Authentication, GHL, SMS and webhook settings present. Values hidden. Connectivity is checked separately. Clock webhook timeout: 10 seconds.');
  }
  if (id === 'effects') {
    const rows = await sql`select status, count(*) as n from dispatch_effects where status not in ('confirmed', 'cancelled', 'scheduled', 'nightly') group by status`;
    const late = count(await sql`select count(*) as n from dispatch_effects where (status = 'scheduled' and due_at < now() - interval '5 minutes') or (status = 'nightly' and send_at < now() - interval '30 minutes')`);
    return result(rows.length || late ? 'warn' : 'pass', `${rows.map(r => `${r.status}: ${r.n}`).join('; ') || 'No unconfirmed sends'}; overdue sends: ${late}. No messages sent by this check.`);
  }
  if (id === 'crm') {
    // Only pending rows need work. Acknowledged rows keep a note in last_error but are done.
    const [r] = await sql`select count(*) filter (where last_error is not null) as failed, count(*) filter (where last_error is null) as waiting
      from dispatch_crm_sync where pending = true and updated_at < now() - interval '45 seconds'`;
    const failed = Number(r?.failed || 0), waiting = Number(r?.waiting || 0);
    return result(failed + waiting ? 'warn' : 'pass', failed + waiting ? `${failed} GHL updates failed; ${waiting} still waiting.` : 'No GHL updates stuck.',
      'Admin > Make / GHL problems: retry or acknowledge each job.');
  }
  if (id === 'feeds') {
    const rows = await sql`select 'jobs' as kind, updated_at from dispatch_feed_cache union all select kind, updated_at from dispatch_roster_cache`;
    // The jobs feed refreshes while the board is open. Rosters load on demand (assets only
    // when Logistics opens), so an idle roster is normal until it is a day old.
    const age = r => Math.max(0, Math.round((Date.now() - Date.parse(r.updated_at)) / 60000));
    const limit = r => r.kind === 'jobs' ? 60 : 24 * 60;
    const stale = rows.filter(r => age(r) > limit(r));
    const ago = m => m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
    return result(!rows.length || stale.length ? 'warn' : 'pass', rows.length ? rows.map(r => `${r.kind}: ${ago(age(r))} old`).join('; ') : 'No cached feeds yet. Refresh the board.',
      stale.some(r => r.kind === 'assets') ? 'Open Logistics to reload assets. If it stays old, check the Make asset scenario.' : 'Refresh the board. If still old, check the Make feed scenario.');
  }
  if (id === 'clocks') {
    const rows = await sql`select clock_in, clock_out, worker_key, last_loc from field_shifts`;
    let invalid = 0, long = 0, stale = 0; const open = new Map();
    for (const r of rows) {
      const a = Date.parse(r.clock_in?.at), b = r.clock_out ? Date.parse(r.clock_out.at) : Date.now();
      if (!Number.isFinite(a) || !Number.isFinite(b) || b < a || a > Date.now()) invalid++;
      if (!r.clock_out) { open.set(r.worker_key, (open.get(r.worker_key) || 0) + 1); if (b - a >= 16 * 3600000) long++; if (Date.now() - Date.parse(r.last_loc?.at || r.clock_in?.at) > 20 * 60000) stale++; }
    }
    const dup = [...open.values()].filter(n => n > 1).length;
    const pins = count(await sql`select count(*) as n from job_geocode where lat is null`);
    const openShifts = [...open.values()].reduce((a, b) => a + b, 0);
    const fixes = [long && 'Jobs Scheduled > Time Clock: clock out the 16+ hour shifts manually', pins && 'fix the job addresses that have no map pin', (invalid || dup) && 'review the flagged shifts in Time Clock'].filter(Boolean);
    // Stale location is normal: phones stop sending when the app is closed. Shown, not a warning.
    return result(invalid || long || dup || pins ? 'warn' : 'pass', `Invalid times: ${invalid}; shifts open 16+ hours: ${long}; duplicate open clocks: ${dup}; unresolved job pins: ${pins}; open shifts: ${openShifts} (${stale} with phone app closed or offline).`,
      fixes.join('; ').replace(/^./, c => c.toUpperCase()) + '.');
  }
  if (id === 'signins') {
    const [r] = await sql`select count(*) as n, count(distinct coalesce(nullif(driver_key, ''), phone)) as who from field_app_signins where ok = false and at > now() - interval '24 hours'`;
    const n = Number(r?.n || 0), who = Number(r?.who || 0);
    return result(n ? 'warn' : 'pass', n ? `${n} refused sign-in tries from ${who} phone${who === 1 ? '' : 's'} in 24 hours (not enabled).` : 'No refused sign-ins in 24 hours.',
      'Admin > Field App Access > Sign in activity: enable real workers; ignore unknown numbers.');
  }
  if (id === 'selftest') {
    const cases = [
      ['missing GPS', () => cleanReading(null), true],
      ['rough GPS', () => cleanReading({lat: 33, lng: -117, acc: 99999999}), true],
      ['missing summary', () => cleanSummary({}, 'en'), true],
      ['missing signature', () => cleanSignature(''), true],
      ['missing breaks', () => cleanSummary({ work: 'Test work', locationConsent: true }, 'en'), true],
      ['missing consent', () => cleanSummary({ work: 'Test work', breaks: 'certified' }, 'en'), true],
      ['overtime authorization', () => cleanSummary({work: 'Test work', breaks: 'certified', locationConsent: true}, 'en', 9), true],
      ['valid GPS', () => cleanReading({lat: 33, lng: -117, acc: 10}), false],
      ['elapsed hours', () => { if (hoursBetween('2026-12-01T16:00:00Z', '2026-12-02T00:30:00Z') !== 8.5) throw new Error(); }, false]
    ];
    const failures = cases.filter(([, fn, throws]) => { try { fn(); return throws; } catch { return !throws; } }).map(c => c[0]);
    return result(failures.length ? 'fail' : 'pass', failures.length ? `Failed: ${failures.join(', ')}` : `${cases.length} synthetic validation cases passed. No worker punches created.`);
  }
  if (id === 'sms') {
    const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN;
    if (!sid || !token) return result('warn', 'Twilio account settings are missing. No message sent.');
    const response = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(sid) + '.json', { signal: AbortSignal.timeout(10000), headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64') } });
    if (!response.ok) throw new Error('Twilio account read failed');
    const account = await response.json();
    return result(account.status === 'active' ? 'pass' : 'warn', account.status === 'active' ? 'Twilio account is active. No SMS sent; handset delivery needs a real device test.' : 'Twilio account is not active or status is missing. Check the Twilio console.');
  }
  if (id === 'geocoder') {
    const lookup = await geocode('1600 Pennsylvania Avenue NW, Washington, DC 20500');
    return result(lookup.pin ? 'pass' : 'warn', lookup.pin ? 'Public address resolved. No job pin saved. This does not verify the GPS permission on a worker phone.' : 'Public address did not resolve. Check provider access and quotas.');
  }
  if (id === 'ghl') {
    const data = await ghl('/locations/' + encodeURIComponent(process.env.GHL_LOCATION_ID || 'QUcu2PEAxPV1sQm1GQCq'), { timeoutMs: 10000 });
    if (!data.location?.id) throw new Error('invalid GHL response');
    return result('pass', 'GHL location read succeeded. No records changed.');
  }
  throw new Error('Unknown check');
}
