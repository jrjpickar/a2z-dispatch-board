// Local sandbox for the driver's day: Field App, the board's Completed > Driver logs, and Slack.
//   node sandbox/driver-worksheet-server.mjs   then open http://localhost:8787/ (all three side by side)
//   http://localhost:8787/driver/ is the phone alone, /board/ the board, /slack/ the made-up Slack channel.
// Real code: driver-app/index.html, /api/driver-worksheet (handleDriverWorksheet + its SQL)
// and the field clock state, on an in-memory PostgreSQL (PGlite). Mocked: the route feed,
// sign in, Make (payloads are kept in memory and shown in the sandbox bar) and Slack (fake-slack.mjs
// answers the real posting code). No network.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from '../netlify/functions/db.mjs';
import { handleDriverWorksheet, sqlDependencies } from '../netlify/functions/driver-worksheet.mjs';
import { workerClockState } from '../lib/field-clock-state.mjs';
import { pacificDay } from '../lib/field-clock.mjs';
import { errorResponse } from '../lib/http.mjs';
import { driverLogSlack, postDriverLog, saveReceipt } from '../lib/driver-day-logs.mjs';
import { handleDriverDayLogs } from '../netlify/functions/driver-day-logs.mjs';
import { createFakeSlack, slackPage } from './fake-slack.mjs';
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
const receiptFiles = memoryStore();
const fakeSlack = createFakeSlack();
const slack = driverLogSlack({ SLACK_DRIVER_LOG_CHANNEL: 'C0SANDBOX', SLACK_BOT_TOKEN_2: 'sandbox' }, fakeSlack.fetch);
const makeLog = [];
const deps = { identity: () => identity, authorize: async () => {}, deliver: async payload => { makeLog.unshift({ at: new Date().toISOString(), ...payload, file_base64: payload.file_base64 ? `(${payload.file_base64.length} base64 chars)` : undefined }); }, ...sqlDependencies(() => sql),
  storeReceipt: receipt => saveReceipt(sql, receiptFiles, receipt),
  afterSend: (who, day) => postDriverLog({ sql, store: receiptFiles, slack, workerKey: who.driverKey, day }) };


// Times inside today (Pacific), so the seeded shifts always land on the same day.
function minutesSincePacificMidnight() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
const at = fraction => new Date(Date.now() - minutesSincePacificMidnight() * fraction * 60000).toISOString();
const doneStops = new Map(); // stop id -> time marked done
const routes = () => {
  const today = pacificDay();
  return [
    { moveId: 'sbx-route-1', jobType: 'container', equipment: '20 yd roll off', assetName: 'Truck 7', clientName: 'Harbor Remodel', scheduledDate: today, scheduledTime: '07:00', stops: [{ id: 's1', address: '412 Alder St, Seattle', type: 'drop_off' }, { id: 's2', address: 'Transfer station', type: 'dump' }] },
    { moveId: 'sbx-route-2', jobType: 'container', equipment: '30 yd roll off', assetName: 'Truck 7', clientName: 'Pine Ave Demo', scheduledDate: today, scheduledTime: '12:00', stops: [{ id: 's3', address: '88 Pine Ave, Seattle', type: 'swap' }] }
  ].map(route => ({ ...route, stops: route.stops.map(stop => ({ ...stop, completedAt: doneStops.get(stop.id) || '' })) }));
};
const shiftRow = (id, route, inAt, outAt) => sql`insert into field_shifts (id, worker_key, worker_name, worker_phone, job_id, job_address, client_name, clock_in, clock_out, signature, summary)
  values (${id}, ${identity.driverKey}, ${identity.name}, ${identity.phone}, ${'driver-route:' + route}, 'Sandbox address', 'Sandbox client',
  ${sql.json({ at: inAt, status: 'onsite' })}, ${outAt ? sql.json({ at: outAt, status: 'onsite' }) : null}, ${outAt ? 'c2lnbmVk' : null},
  ${outAt ? sql.json({ work: 'Sandbox', at: outAt, locationConsent: true }) : null})`;
async function seed() {
  await sql`delete from field_shifts`; await sql`delete from driver_worksheet_days`; await sql`delete from truck_mileage_photos`; await sql`delete from driver_receipts`; makeLog.length = 0; fakeSlack.reset();
  doneStops.clear(); doneStops.set('s1', at(0.5));
  await shiftRow('shift-sbx-day-' + randomUUID().slice(0, 8), 'sbx-route-1', at(0.8), null); // one clock in for the day
  await seedLogs();
}
// Made-up logs from other drivers, sent and posted to the fake Slack with the real code.
const drawn = (label, color) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#fff"/><rect x="20" y="20" width="260" height="60" fill="${color}"/><text x="150" y="60" font-family="monospace" font-size="24" fill="#fff" text-anchor="middle">SAMPLE</text><text x="150" y="200" font-family="monospace" font-size="26" text-anchor="middle">${label}</text></svg>`);
async function seedLogs() {
  const daysAgo = n => { const [y, m, d] = pacificDay().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10); };
  const trip = (action, address, customer, containerType, tons, dumpFee, paymentMethod, extra = {}) => ({ id: randomUUID(), action, address, customer, containerType, tons, dumpFee, paymentMethod, checkNumber: '', receiptIds: [], ...extra });
  const logs = [
    ['Sample Driver One', daysAgo(1), 14, 22.5, [trip('drop_off', '900 Union St', 'Union Tower TI', '20 yd', null, null, ''), trip('swap', '27 Cedar Ct', 'Cedar Clinic', '20 yd', 4.1, 212.5, 'card', { label: '$212.50' }), trip('pick_up', '55 Extra Way', 'Walk up', '10 yd', 1.4, 96, 'check', { checkNumber: '1042', unscheduled: true, label: '$96.00' })]],
    ['Sample Driver Two', daysAgo(1), 15, 23, [trip('pick_up', '1500 Dock Rd', 'Dock Warehouse', '40 yd', 6.8, 388, 'account', { label: '$388.00' })]],
    ['Sample Driver One', daysAgo(2), 14.5, 21, [trip('swap', '3100 Lakeview Blvd', 'Lakeview School', '30 yd', 3.6, null, '')]]
  ];
  for (const [name, day, from, to, rows] of logs.reverse()) {
    const workerKey = 'sample:' + name, worksheetId = randomUUID(), utc = hour => new Date(Date.parse(day + 'T00:00:00Z') + hour * 3600000).toISOString();
    for (const row of rows) if (row.label) {
      const id = 'driver-receipt-' + randomUUID().replaceAll('-', '');
      await saveReceipt(sql, receiptFiles, { id, workerKey, day, worksheetId, rowId: row.id, fileName: `Driver receipt ${day}.svg`, mimeType: 'image/svg+xml', bytes: drawn(row.label, '#2c5f7c') });
      row.receiptIds.push(id); delete row.label;
    }
    const log = { clockInAt: utc(from), clockOutAt: utc(to), workedMinutes: (to - from) * 60, shifts: [], rows };
    await sql`insert into driver_worksheet_days (worker_key, day, driver_name, worksheet_id, rows, sent_at, sent_hash, sent_count, sent_log)
      values (${workerKey}, ${day}, ${name}, ${worksheetId}, ${sql.json(rows)}, ${utc(to)}::timestamptz, ${worksheetId}, 1, ${sql.json(log)})`;
    await postDriverLog({ sql, store: receiptFiles, slack, workerKey, day });
  }
}
await seed();

const keys = [identity.driverKey, 'name:sandbox driver'];
async function sandboxOp(op) {
  const [open] = await sql`select id from field_shifts where clock_out is null`;
  const now = new Date().toISOString();
  if (op === 'clockOut' && open) await sql`update field_shifts set clock_out = ${sql.json({ at: now, status: 'onsite' })}, signature = 'c2lnbmVk', summary = ${sql.json({ work: 'Sandbox', at: now, locationConsent: true })} where id = ${open.id}`;
  if (op === 'clockIn' && !open) await shiftRow('shift-sbx-' + randomUUID().slice(0, 12), 'sbx-route-1', now, null);
  if (op === 'slackDown' || op === 'slackUp') fakeSlack.down = op === 'slackDown';
  if (op === 'reset') await seed();
  if (op === 'noRoutes') { await seed(); await sql`delete from field_shifts`; doneStops.clear(); }
}

// The board with made-up answers, opened on Completed > Driver logs.
const boardAnswers = { '/api/session': { signedIn: true, user: { id: 'sandbox', name: 'Sandbox Dispatcher' }, isAdmin: false, isSenior: false, isViewer: false, via: 'pin' },
  '/api/dashboard-data': { jobs: [], sharedState: [] }, '/api/shared-state': { sharedState: [], pendingSync: [] }, '/api/roster': [], '/api/logistics-data': { moves: [] },
  '/api/manual-workers': { workers: [], hidden: [] }, '/api/workflow-effect': { issues: [] } };
const boardOpener = `<script>(()=>{const t=setInterval(()=>{if(!document.getElementById('whoamiText')?.textContent.includes('Sandbox'))return;clearInterval(t);document.getElementById('completedViewTab').click();document.querySelector('[data-completed-show=logs]').click();},150);})();</script>`;
const allPage = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Driver logs sandbox</title>
<style>*{box-sizing:border-box}body{margin:0;height:100vh;display:grid;grid-template:auto 1fr/390px 1fr;font:14px/1.4 system-ui;background:#1c1d1f;color:#eee}header{grid-column:1/3;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 12px}
button{font:inherit;padding:6px 12px;border:0;border-radius:6px;background:#3a3c40;color:#eee;cursor:pointer}button[aria-pressed=true]{background:#e0a800;color:#111}iframe{width:100%;height:100%;border:0;background:#fff}main{min-width:0;border-left:4px solid #1c1d1f}main iframe[hidden]{display:none}
#phoneBtn{display:none}@media(max-width:820px){body{grid-template-columns:1fr}header{grid-column:1}header span:not([style]){display:none}#phoneBtn{display:inline-block}main{border:0}body:has(#phoneBtn[aria-pressed=true]) main,body:not(:has(#phoneBtn[aria-pressed=true]))>iframe{display:none}}</style>
<header><b>SANDBOX</b><span>Phone left. Pick what shows right:</span><button data-show="phone" id="phoneBtn" aria-pressed="false">Phone</button><button data-show="slack" aria-pressed="true">Slack</button><button data-show="board" aria-pressed="false">Board, Completed</button><span style="flex:1"></span><button id="down" aria-pressed="false">Make Slack fail</button></header>
<iframe id="phone" src="/driver/" title="Field App"></iframe><main><iframe id="slack" src="/slack/" title="Slack"></iframe><iframe id="board" src="/board/" title="Board" hidden></iframe></main>
<script>if(innerWidth<=820)setTimeout(()=>phoneBtn.click());document.querySelectorAll('[data-show]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-show]').forEach(x=>{x.setAttribute('aria-pressed',x===b);if(x.dataset.show!=='phone'&&b.dataset.show!=='phone')document.getElementById(x.dataset.show).hidden=x!==b;});
if(b.dataset.show==='board')document.getElementById('board').contentWindow.document.querySelector('[data-completed-show=logs]')?.click();});
down.onclick=async()=>{const on=down.getAttribute('aria-pressed')!=='true';await fetch('/__sandbox/op',{method:'POST',body:on?'slackDown':'slackUp'});down.setAttribute('aria-pressed',on);};</script>`;

const head = `<script>
// The preview pane blocks location, so the sandbox phone has a made-up one.
if (!navigator.webdriver) Object.defineProperty(navigator, 'geolocation', { value: { watchPosition(ok) { const send = () => ok({ coords: { latitude: 47.606, longitude: -122.332, accuracy: 12 }, timestamp: Date.now() }); setTimeout(send, 50); return setInterval(send, 20000); }, clearWatch(id) { clearInterval(id); }, getCurrentPosition(ok) { ok({ coords: { latitude: 47.606, longitude: -122.332, accuracy: 12 }, timestamp: Date.now() }); } } });
if (!navigator.webdriver && navigator.permissions) navigator.permissions.query = async () => ({ state: 'granted', addEventListener() {} });
localStorage.setItem('a2zDriverToken','sandbox');localStorage.setItem('a2zDriverName','Sandbox Driver');
if (navigator.serviceWorker) navigator.serviceWorker.getRegistrations().then(r => r.forEach(x => x.unregister()));</script>`;
const bar = `<style>#sbx{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#111;color:#eee;font:12px/1.4 ui-monospace,monospace;padding:8px;max-height:38vh;overflow:auto;border-top:3px solid #e0a800}
#sbx button{font:inherit;margin:0 6px 6px 0;padding:6px 10px;border-radius:6px;border:0;background:#e0a800;color:#111;cursor:pointer}#sbx pre{white-space:pre-wrap;margin:4px 0;color:#9fe}</style>
<div id="sbx"><b>SANDBOX</b> · local only, Make is mocked ·
<button data-op="clockOut">End day (signed)</button><button data-op="clockIn">Start day again</button><button data-op="reset">Reset day</button><button data-op="noRoutes">Reset, day not started</button>
<style>.framed #sbxState,.framed #sbxLog{display:none}</style><div id="sbxState"></div><pre id="sbxLog"></pre></div>
<script>(function(){if(parent!==window)document.getElementById('sbx').classList.add('framed');async function draw(){const s=await (await fetch('/__sandbox/state')).json();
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
    if (url.pathname === '/') return send(res, 200, allPage, 'text/html; charset=utf-8');
    if (url.pathname === '/slack/') return send(res, 200, slackPage, 'text/html; charset=utf-8');
    if (url.pathname === '/__sandbox/slack') return send(res, 200, fakeSlack.view());
    if (url.pathname.startsWith('/__sandbox/slack-file/')) { const file = fakeSlack.file(url.pathname.split('/').pop()); return file ? send(res, 200, file.bytes, file.type) : send(res, 404, 'not found', 'text/plain'); }
    if (url.pathname === '/board/') { const html = await readFile(new URL('index.html', root), 'utf8'), end = html.lastIndexOf('</body>'); return send(res, 200, html.slice(0, end) + boardOpener + html.slice(end), 'text/html; charset=utf-8'); }
    if (url.pathname === '/api/driver-day-logs') {
      const allow = async () => ({ uid: 'sandbox' });
      const answer = await handleDriverDayLogs(new Request(url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? body : undefined }),
        { sql, store: async () => receiptFiles, slack, session: allow, money: async () => true, write: allow });
      return send(res, answer.status, Buffer.from(await answer.arrayBuffer()), answer.headers.get('content-type'));
    }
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
    if (url.pathname === '/api/driver-stop-action' && req.method === 'POST') {
      const b = JSON.parse(body.toString());
      if (b.completed) doneStops.set(b.stopId, new Date().toISOString()); else doneStops.delete(b.stopId);
      return send(res, 200, { ok: true });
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
    if (boardAnswers[url.pathname] && req.method === 'GET') return send(res, 200, boardAnswers[url.pathname]);
    send(res, 404, { error: 'Not in the sandbox' });
  } catch (error) { console.error(error); send(res, 500, { error: error.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`Driver worksheet sandbox: http://localhost:${PORT}/`));
