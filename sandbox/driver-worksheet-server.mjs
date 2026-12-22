// Local sandbox for the whole-day driver worksheet (Field App).
//   node sandbox/driver-worksheet-server.mjs   then open http://localhost:8787/driver/
// Real code: driver-app/index.html, /api/driver-worksheet (handleDriverWorksheet + its SQL)
// and the field clock state, on an in-memory PostgreSQL (PGlite). Mocked: the route feed,
// sign in, and Make (payloads are kept in memory and shown in the sandbox bar). No network.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { handleDriverWorksheet, sqlDependencies } from '../netlify/functions/driver-worksheet.mjs';
import { workerClockState } from '../lib/field-clock-state.mjs';
import { pacificDay } from '../lib/field-clock.mjs';
import { errorResponse } from '../lib/http.mjs';
import { listMileagePhotos, readMileagePhoto, requireMileagePhoto, saveMileagePhoto } from '../lib/truck-mileage.mjs';

const PORT = Number(process.env.PORT || 8787);
const root = new URL('../', import.meta.url);
const identity = { driverKey: 'phone:2065550199', name: 'Sandbox Driver', phone: '+12065550199' };

function adapter(engine) {
  const run = async (strings, ...values) => (await engine.query(strings.reduce((text, part, i) => text + (i ? '$' + i : '') + part, ''), values)).rows;
  run.json = value => JSON.stringify(value);
  run.begin = callback => engine.transaction(tx => callback(adapter(tx)));
  return run;
}
const sql = adapter(new PGlite());
await ensureSchema(sql);

// Mileage photos: the real save and clock in check, with Netlify Blobs kept in memory.
const memoryStore = () => { const files = new Map(); return {
  async set(key, blob) { files.set(key, await blob.arrayBuffer()); }, async get(key) { return files.get(key) || null; },
  async getMetadata(key) { return files.has(key) ? { metadata: {} } : null; }, async delete(key) { files.delete(key); } }; };
const photoStores = { active: memoryStore(), archive: memoryStore() };
const makeLog = [];
const deps = { identity: () => identity, authorize: async () => {}, deliver: async payload => { makeLog.unshift({ at: new Date().toISOString(), ...payload, file_base64: payload.file_base64 ? `(${payload.file_base64.length} base64 chars)` : undefined }); }, ...sqlDependencies(() => sql) };

// Times inside today (Pacific), so the seeded shifts always land on the same day.
function minutesSincePacificMidnight() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
const at = fraction => new Date(Date.now() - minutesSincePacificMidnight() * fraction * 60000).toISOString();
const routes = () => {
  const today = pacificDay();
  return [
    { moveId: 'sbx-route-1', jobType: 'container', clientName: 'Harbor Remodel', scheduledDate: today, scheduledTime: '07:00', stops: [{ id: 's1', address: '412 Alder St, Seattle', type: 'drop_off' }, { id: 's2', address: 'Transfer station', type: 'dump' }] },
    { moveId: 'sbx-route-2', jobType: 'container', clientName: 'Pine Ave Demo', scheduledDate: today, scheduledTime: '12:00', stops: [{ id: 's3', address: '88 Pine Ave, Seattle', type: 'swap' }] }
  ];
};
const shiftRow = (id, route, inAt, outAt) => sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, job_address, client_name, clock_in, clock_out, signature, summary)
  values (${id}, ${identity.driverKey}, ${identity.name}, ${identity.phone}, ${'driver-route:' + route}, 'Sandbox address', 'Sandbox client',
  ${sql.json({ at: inAt, status: 'onsite' })}, ${outAt ? sql.json({ at: outAt, status: 'onsite' }) : null}, ${outAt ? 'c2lnbmVk' : null},
  ${outAt ? sql.json({ work: 'Sandbox', at: outAt, locationConsent: true }) : null})`;
async function seed() {
  await sql`delete from field_shifts`; await sql`delete from driver_worksheet_days`; await sql`delete from truck_mileage_photos`; makeLog.length = 0;
  await shiftRow('shift-sbx-route1-' + randomUUID().slice(0, 8), 'sbx-route-1', at(0.9), at(0.6));
  await shiftRow('shift-sbx-route2-' + randomUUID().slice(0, 8), 'sbx-route-2', at(0.4), null);
}
await seed();

const keys = [identity.driverKey, 'name:sandbox driver'];
async function sandboxOp(op) {
  const [open] = await sql`select id from field_shifts where clock_out is null`;
  const now = new Date().toISOString();
  if (op === 'clockOut' && open) await sql`update field_shifts set clock_out = ${sql.json({ at: now, status: 'onsite' })}, signature = 'c2lnbmVk', summary = ${sql.json({ work: 'Sandbox', at: now, locationConsent: true })} where id = ${open.id}`;
  if (op === 'clockIn' && !open) await shiftRow('shift-sbx-' + randomUUID().slice(0, 12), 'sbx-route-2', now, null);
  if (op === 'reset') await seed();
  if (op === 'noRoutes') { await seed(); await sql`delete from field_shifts`; }
}

const head = `<script>localStorage.setItem('a2zDriverToken','sandbox');localStorage.setItem('a2zDriverName','Sandbox Driver');
if (navigator.serviceWorker) navigator.serviceWorker.getRegistrations().then(r => r.forEach(x => x.unregister()));</script>`;
const bar = `<style>#sbx{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#111;color:#eee;font:12px/1.4 ui-monospace,monospace;padding:8px;max-height:38vh;overflow:auto;border-top:3px solid #e0a800}
#sbx button{font:inherit;margin:0 6px 6px 0;padding:6px 10px;border-radius:6px;border:0;background:#e0a800;color:#111;cursor:pointer}#sbx pre{white-space:pre-wrap;margin:4px 0;color:#9fe}</style>
<div id="sbx"><b>SANDBOX</b> · local only, Make is mocked ·
<button data-op="clockOut">Clock out open route (signed)</button><button data-op="clockIn">Clock in route 2 again</button><button data-op="reset">Reset day</button><button data-op="noRoutes">Reset, no route clock in</button>
<div id="sbxState"></div><pre id="sbxLog"></pre></div>
<script>(function(){async function draw(){const s=await (await fetch('/__sandbox/state')).json();
document.getElementById('sbxState').textContent='Shifts today: '+s.shifts.map(x=>x.route+' '+(x.out?'clocked out':'OPEN')).join(' | ')+' · saved draft rows: '+s.draftRows+' · sent version: '+s.sentVersion;
document.getElementById('sbxLog').textContent=s.make.length?'Make received:\\n'+s.make.map(m=>m.at.slice(11,19)+' '+m.flow+(m.version?' v'+m.version+(m.edited?' (edited)':''):'')+' worked '+(m.workedMinutes??'-')+' min, routes '+(m.routeIds||[m.routeId]).join(',')+', rows '+(m.rows?m.rows.length:'-')).join('\\n'):'Make received: nothing yet';}
document.getElementById('sbx').addEventListener('click',async e=>{const b=e.target.closest('button[data-op]');if(!b)return;await fetch('/__sandbox/op',{method:'POST',body:b.dataset.op});location.reload();});
setInterval(draw,2000);draw();})();</script>`;

const types = { '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const send = (res, status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (url.pathname === '/' ) { res.writeHead(302, { location: '/driver/' }); return res.end(); }
    if (url.pathname === '/driver/' || url.pathname === '/driver/index.html') {
      const html = await readFile(new URL('driver-app/index.html', root), 'utf8');
      return send(res, 200, html.replace('</head>', head + '</head>').replace('</body>', bar + '</body>'), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/driver/sw.js') return send(res, 404, 'no service worker in the sandbox', 'text/plain');
    if (url.pathname.startsWith('/driver/')) {
      const name = url.pathname.slice('/driver/'.length);
      if (!/^[\w.-]+$/.test(name)) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, await readFile(new URL('driver-app/' + name, root)), types[name.slice(name.lastIndexOf('.'))] || 'application/octet-stream');
    }
    if (url.pathname === '/api/driver-moves') return send(res, 200, { routes: routes(), jobs: [], canLogWorksheet: true, at: new Date().toISOString() });
    if (url.pathname === '/api/field-clock') {
      if (req.method === 'POST') { const b = JSON.parse(body.toString() || '{}');
        if (b.op === 'clockOut') await sandboxOp(b.op);
        if (b.op === 'clockIn') {
          const id = 'shift-' + b.requestId;
          try { await requireMileagePhoto(sql, { shiftId: id, jobId: b.jobId, keys }); }
          catch (error) { const refused = errorResponse(error); return send(res, refused.status, await refused.text()); }
          await shiftRow(id, b.jobId.replace('driver-route:', ''), new Date().toISOString(), null);
        }
      }
      return send(res, 200, await workerClockState(sql, keys));
    }
    if (url.pathname === '/api/truck-mileage') {
      let answer;
      try {
        const id = url.searchParams.get('photo');
        if (req.method === 'POST') answer = Response.json(await saveMileagePhoto(sql, photoStores, { requestId: url.searchParams.get('requestId'), jobId: url.searchParams.get('jobId'), bytes: body, keys, workerKey: identity.driverKey, workerName: identity.name }));
        else if (id) { const photo = await readMileagePhoto(sql, photoStores, id); answer = new Response(photo.data, { headers: { 'content-type': photo.mimeType } }); }
        else answer = Response.json(await listMileagePhotos(sql, { archived: url.searchParams.get('view') === 'archived', search: url.searchParams.get('q') || '', day: url.searchParams.get('day') || '' }));
      } catch (error) { answer = errorResponse(error); }
      return send(res, answer.status, Buffer.from(await answer.arrayBuffer()), answer.headers.get('content-type'));
    }
    if (url.pathname === '/api/field-request') return send(res, 200, { requests: [], tools: [] });
    if (url.pathname === '/api/driver-worksheet') {
      const request = new Request(url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? body : undefined });
      const response = await handleDriverWorksheet(request, deps);
      return send(res, response.status, await response.text());
    }
    if (url.pathname === '/__sandbox/op' && req.method === 'POST') { await sandboxOp(body.toString()); return send(res, 200, { ok: true }); }
    if (url.pathname === '/__sandbox/state') {
      const shifts = await sql`select job_id, clock_out from field_shifts order by created_at`;
      const [day] = await sql`select rows, sent_count from driver_worksheet_days where day = ${pacificDay()}`;
      const rows = day ? (typeof day.rows === 'string' ? JSON.parse(day.rows) : day.rows) : [];
      return send(res, 200, { shifts: shifts.map(s => ({ route: s.job_id.replace('driver-route:', ''), out: !!s.clock_out })), draftRows: rows.length, sentVersion: day?.sent_count || 0, make: makeLog.slice(0, 12) });
    }
    send(res, 404, { error: 'Not in the sandbox' });
  } catch (error) { console.error(error); send(res, 500, { error: error.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`Driver worksheet sandbox: http://localhost:${PORT}/driver/`));
