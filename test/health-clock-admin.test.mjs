import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
const pg = new PGlite();
function adapter(e) {
  const sql = async (s, ...v) => (await e.query(s.reduce((t, p, i) => t + (i ? '$' + i : '') + p, ''), v)).rows;
  sql.json = JSON.stringify; sql.unsafe = async q => (await e.query(q)).rows;
  sql.begin = cb => e.transaction(tx => cb(adapter(tx))); return sql;
}
const sql = adapter(pg), real = await import('../netlify/functions/db.mjs');
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema: real.ensureSchema } });
process.env.SESSION_SECRET = 'health-test-session-secret'; process.env.DRIVER_TOKEN_SECRET = 'health-test-worker-secret'; process.env.API_AUTH_ENFORCE = 'on';
const { signSession } = await import('../lib/session.mjs');
const { clockRevision, correction } = await import('../lib/time-clock-admin.mjs');
const { runCheck, CHECKS } = await import('../lib/health.mjs');
const { sendWorkflow } = await import('../lib/effects.mjs');
const { default: health } = await import('../netlify/functions/health.mjs');
const { default: clock } = await import('../netlify/functions/time-clock.mjs');
const { default: field } = await import('../netlify/functions/field-clock.mjs');
const { signDriverToken } = await import('../lib/driver-token.mjs');
const owner = signSession({ id: 'owner', name: 'Owner', email: 'jesse@a2zcs.net' }, 'pin');
const admin = signSession({ id: 'admin', name: 'Admin' }, 'pin');
const user = signSession({ id: 'user', name: 'User' }, 'user_id');
const viewer = signSession({ id: 'viewer', name: 'Viewer' }, 'user_id');
const locked = signSession({ id: 'owner', name: 'Owner', email: 'jesse@a2zcs.net' }, 'user_id');
const origin = 'https://board.test'; let sequence = 0, posted = [];
async function call(fn, token, body, query = '') {
  const bg = [];
  const res = await fn(new Request(origin + '/api/' + (fn === health ? 'health' : 'time-clock') + query, {
    method: body ? 'POST' : 'GET', headers: { ...(token ? {'x-a2z-session': token} : {}), origin, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {})
  }), {waitUntil: task => bg.push(task)});
  await Promise.all(bg); return {status: res.status, data: await res.json()};
}
async function seed(id = 's1', cin = '2026-12-01T16:00:00.000Z', cout = null) {
  await sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, clock_in, clock_out, last_loc, summary)
    values (${id}, ${'phone:' + id}, ${id}, '', 'j1', ${sql.json({at: cin, lat: 33, lng: -117, status: 'onsite'})}, ${cout ? sql.json({at:cout, lat:33,lng:-117,status:'onsite'}) : null}, ${sql.json({at:cin,lat:33,lng:-117,status:'onsite'})}, null)`;
  return (await sql`select * from field_shifts where id = ${id}`)[0];
}
const body = (row, fields = {}) => ({ op: 'adjust', shiftId: row.id, revision: clockRevision(row), clockInAt: row.clock_in.at, clockOutAt: row.clock_out?.at || null, reason: 'Correct missed punch', requestId: 'correction-' + ++sequence, ...fields });
test.before(async () => {
  await real.ensureSchema(sql);
  await sql`insert into dispatch_admins (user_id, name) values ('admin','Admin')`;
  await sql`insert into dispatch_user_roles (user_id, name, role) values ('viewer','Viewer','viewer')`;
  globalThis.fetch = async (url, init = {}) => { posted.push({url: String(url), init}); return new Response('Accepted'); };
});
test('health requires trusted senior rights; regular admins, users, viewers, locked senior and anonymous refused', async () => {
  for (const token of [null, admin, user, viewer, locked]) assert.ok([401,403].includes((await call(health, token)).status));
  const r = await call(health, owner); assert.equal(r.status, 200); assert.equal(r.data.checks.length, CHECKS.length - 3); assert.ok(r.data.checks.some(c => c.id === 'schema' && c.status === 'pass'));
  assert.equal(posted.length, 0, 'safe checks make no external requests');
});
test('all database checks and synthetic scenarios execute; rollback leaves no diagnostic records', async () => {
  for (const id of ['database','schema','transaction','selftest','effects','crm','clocks','signins']) assert.equal((await runCheck(id, sql)).status, 'pass', id);
  assert.equal((await sql`select * from dispatch_activity where actor_id = 'health'`).length, 0);
});
test('health selectable checks reject arbitrary IDs and hide raw provider secrets on failures', async () => {
  assert.equal((await call(health, owner, {checks:['not-a-check']})).status, 400);
  assert.equal((await call(health, owner, {checks:[]})).status, 400);
  const r = await call(health, owner, {checks:['selftest']}); assert.equal(r.data.checks.length, 1); assert.equal(r.data.checks[0].status, 'pass');
  const original = globalThis.fetch;
  process.env.GHL_API_TOKEN = 'TOP_SECRET_TEST_TOKEN';
  globalThis.fetch = async () => { throw new Error('TOP_SECRET_TEST_TOKEN https://private-provider/token'); };
  const failed = await call(health, owner, {checks:['ghl']}); assert.equal(failed.data.checks[0].status, 'fail'); assert.ok(!JSON.stringify(failed.data).includes('TOP_SECRET'));
  globalThis.fetch = original;
});
test('health identifies stuck deliveries, sign-in failures, invalid shifts and stale cache', async () => {
  await sql`insert into dispatch_effects (effect_id,request_id,kind,fingerprint,status) values ('failed','failed','clock','x','uncertain')`;
  await sql`insert into field_app_signins (ok) values (false)`;
  await sql`insert into dispatch_feed_cache (key,data,updated_at) values ('ghl-jobs','[]'::jsonb,now()-interval '2 hours')`;
  await seed('long');
  for (const id of ['effects','signins','feeds','clocks']) assert.equal((await runCheck(id, sql)).status, 'warn', id);
});
test('time writes require admin and same-origin protection', async () => {
  const row = await seed('auth');
  for (const token of [null, user, viewer, locked]) assert.ok([401,403].includes((await call(clock, token, body(row, {clockInAt:'2026-12-01T15:00:00Z'}))).status));
  const res = await clock(new Request(origin + '/api/time-clock', {method:'POST', headers: {'x-a2z-session':owner, origin:'https://evil.test','content-type':'application/json'}, body:JSON.stringify(body(row))}));
  assert.equal(res.status,403);
});
test('manual clock out saves audited punch, queues exactly one Make run and replays safely', async () => {
  const row = await seed('manual'); const request = body(row,{op:'clockOut',clockOutAt:'2026-12-01T23:00:00Z'});
  posted = [];
  let r = await call(clock,admin,request); assert.equal(r.status,200); assert.equal(posted.length,1);
  const payload = JSON.parse(posted[0].init.body); assert.equal(payload.action,'clockOut'); assert.equal(payload.manual,true); assert.equal(payload.signature,''); assert.equal(payload.breaksCertified,''); assert.equal(payload.latitude,null); assert.equal(payload.hoursWorked,7);
  r = await call(clock,admin,request); assert.equal(r.status,200); assert.equal(r.data.replayed,true); assert.equal(posted.length,1);
  assert.equal((await sql`select * from time_clock_audit where shift_id = 'manual'`).length,1);
  assert.equal((await call(clock,admin,{...request,reason:'Changed reason'})).status,409);
});
test('adjustment persists before/after and refuses stale edits, overlaps, future times and missing reason', async () => {
  const row = await seed('adjust','2026-12-02T16:00:00.000Z','2026-12-02T23:00:00.000Z');
  const b = body(row,{clockInAt:'2026-12-02T15:00:00Z'});
  assert.equal((await call(clock,owner,{...b,reason:''})).status,400);
  assert.equal((await call(clock,owner,{...b,clockInAt:'2099-01-01T15:00:00Z'})).status,400);
  const beforePosts = posted.length;
  assert.equal((await call(clock,owner,b)).status,200); assert.equal(posted.length,beforePosts,'adjustment does not duplicate payroll webhook');
  assert.equal((await call(clock,owner,{...b,requestId:'different-request'})).status,409);
  const [saved] = await sql`select * from field_shifts where id='adjust'`; assert.equal(saved.clock_in.status,'manual'); assert.equal(saved.clock_out.status,'onsite');
  const [audit] = await sql`select * from time_clock_audit where shift_id='adjust'`; assert.equal(audit.before_data.clockIn.at,row.clock_in.at); assert.equal(audit.after_data.clockIn.at,'2026-12-02T15:00:00.000Z');
  await seed('overlap','2026-12-02T10:00:00.000Z','2026-12-02T15:00:00.000Z');
  await sql`update field_shifts set worker_key='phone:adjust' where id='overlap'`;
  assert.equal((await call(clock,owner,body(saved,{clockInAt:'2026-12-02T14:00:00Z'}))).status,409);
});
test('failed audit insert rolls back the shift and webhook queue', async () => {
  const row = await seed('atomic');
  const {editClock} = await import('../lib/time-clock-admin.mjs');
  function failing(e) { const base = adapter(e); const f = async (s,...v) => { if (s.join('').includes('insert into time_clock_audit')) throw new Error('audit unavailable'); return base(s,...v); }; f.json=JSON.stringify; return f; }
  const failingSql = Object.assign((...args) => sql(...args), {json:JSON.stringify,begin:cb=>pg.transaction(tx=>cb(failing(tx)))});
  await assert.rejects(()=>editClock(failingSql,{uid:'owner',name:'Owner'},body(row,{op:'clockOut',clockOutAt:'2026-12-01T23:00:00Z'})),/audit unavailable/);
  assert.equal((await sql`select clock_out from field_shifts where id='atomic'`)[0].clock_out,null);
});
test('closed shift cannot be clocked out twice; malformed date, reversed times and unchanged edits refused', async () => {
  const row = (await sql`select * from field_shifts where id='manual'`)[0];
  assert.equal((await call(clock,owner,body(row,{op:'clockOut',clockOutAt:'2026-12-01T23:00:00Z'}))).status,409);
  assert.throws(()=>correction(row,{op:'adjust',reason:'Test reason',clockInAt:'bad',clockOutAt:row.clock_out.at}),/valid date/);
  assert.throws(()=>correction(row,{op:'adjust',reason:'Test reason',clockInAt:row.clock_out.at,clockOutAt:row.clock_in.at}),/at or after/);
  assert.throws(()=>correction(row,{op:'adjust',reason:'Test reason',clockInAt:row.clock_in.at,clockOutAt:row.clock_out.at}),/No time changes/);
  assert.equal((await call(clock,owner,null,'?day=2026-02-31')).status,400);
});
test('phone preview uses the exact same open/recent state as field app, including after manual clock-out', async () => {
  await sql`insert into dispatch_driver_codes (driver_key,name,phone) values ('phone:5550000001','Phone Worker','+15550000001')`;
  const token = signDriverToken({driverKey:'phone:5550000001',name:'Phone Worker',phone:'+15550000001'});
  const row = await seed('phone-sync',new Date(Date.now()-3600000).toISOString());
  await sql`update field_shifts set worker_key='phone:5550000001', worker_name='Phone Worker', worker_phone='+15550000001' where id='phone-sync'`;
  const getPhone = async () => (await field(new Request(origin+'/api/field-clock',{headers:{authorization:'Bearer '+token}}))).json();
  const query = '?worker=phone%3A5550000001&name=Phone%20Worker&phone=%2B15550000001';
  assert.deepEqual((await call(clock,owner,null,query)).data.workerState,await getPhone());
  const current = (await sql`select * from field_shifts where id=${row.id}`)[0];
  assert.equal((await call(clock,owner,body(current,{op:'clockOut',clockOutAt:new Date().toISOString()}))).status,200);
  assert.deepEqual((await call(clock,owner,null,query)).data.workerState,await getPhone());
  assert.equal((await getPhone()).open,null);
});
test('clock delivery timeout is exactly ten seconds for initial sends and retries regardless of overrides', async () => {
  const original = AbortSignal.timeout, values=[];
  AbortSignal.timeout = ms => { values.push(ms); return new AbortController().signal; };
  try { for (const timeoutMs of [undefined,15000,45000,2000]) await sendWorkflow('clock',{action:'clockIn'},'timeout-test',{timeoutMs}); }
  finally { AbortSignal.timeout = original; }
  assert.deepEqual(values,[10000,10000,10000,10000]);
});
test('timed-out clock delivery remains an uncertain send for Admin review', async () => {
  const original = globalThis.fetch; globalThis.fetch=async()=>{throw new DOMException('Timed out','TimeoutError');};
  const row = await seed('timeout');
  try { assert.equal((await call(clock,owner,body(row,{op:'clockOut',clockOutAt:'2026-12-01T23:00:00Z'}))).status,200); }
  finally { globalThis.fetch=original; }
  const effects = await sql`select status from dispatch_effects where payload->>'shiftId'='timeout'`;
  assert.equal(effects[0].status,'uncertain'); assert.ok((await sql`select clock_out from field_shifts where id='timeout'`)[0].clock_out);
});
test('late geocoder response cannot overwrite an audited correction', async () => {
  const {finishPunch} = await import('../lib/clock-runs.mjs');
  const row = await seed('geocode-race','2026-12-03T16:00:00.000Z','2026-12-03T23:00:00.000Z');
  await sql`update field_shifts set job_address='Public test address', job_id='geo-job' where id='geocode-race'`;
  const originalRow = (await sql`select * from field_shifts where id='geocode-race'`)[0];
  let resume, entered;
  const started = new Promise(resolve => entered=resolve), pending = new Promise(resolve=>resume=resolve);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('geocoding.geo.census.gov')) { entered(); await pending; return Response.json({result:{addressMatches:[{coordinates:{x:-117,y:33}}]}}); }
    return originalFetch(url,init);
  };
  try {
    const background = finishPunch(sql,'clockOut',originalRow,false);
    await started;
    const edit = await call(clock,owner,body(originalRow,{clockOutAt:'2026-12-03T22:00:00Z'}));
    assert.equal(edit.status,200);
    resume(); await background;
    const [saved] = await sql`select clock_out from field_shifts where id='geocode-race'`;
    assert.equal(saved.clock_out.at,'2026-12-03T22:00:00.000Z'); assert.equal(saved.clock_out.status,'manual');
  } finally { resume(); globalThis.fetch=originalFetch; }
});
test('explicit live provider checks use reads and expose only status', async () => {
  const originalFetch=globalThis.fetch;
  process.env.TWILIO_ACCOUNT_SID='test-account'; process.env.TWILIO_AUTH_TOKEN='test-token';
  globalThis.fetch=async(url,init={})=>{
    assert.notEqual(init.method,'POST');
    if(String(url).includes('twilio.com'))return Response.json({status:'active'});
    if(String(url).includes('geocoding.geo.census.gov'))return Response.json({result:{addressMatches:[{coordinates:{x:-117,y:33}}]}});
    return Response.json({location:{id:'test-location'}});
  };
  try { for (const id of ['ghl','sms','geocoder']) assert.equal((await runCheck(id,sql)).status,'pass',id); }
  finally{globalThis.fetch=originalFetch;}
});
test.after(()=>pg.close());
