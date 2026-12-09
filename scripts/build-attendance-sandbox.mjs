// Renders the whole Admin page the way production shows it: the board's top bar and tabs, the Admin heading
// and toolbar, and the real panels (markup, CSS and script copied out of index.html), with Employee stats as a
// folded dropdown. Data is an in-memory stand-in for /api/attendance; nothing leaves the page.
// Run: node scripts/build-attendance-sandbox.mjs   Output: sandbox/attendance-sandbox.html
import { readFile, writeFile } from 'node:fs/promises';
const read = f => readFile(new URL('../' + f, import.meta.url), 'utf8');
const html = await read('index.html');
const cut = (src, from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a + 1); if (a < 0 || b < 0) throw new Error('marker missing: ' + from); return src.slice(a, b); };
const styles = [...html.matchAll(/<style[^>]*>[\s\S]*?<\/style>/gi)].map(m => m[0]).join('\n');
const topbar = cut(html, '<div class="topbar">', '<div class="dispatch-view" ');
const tabs = topbar.slice(topbar.indexOf('<div class="dispatch-view-tabs"')).replace('id="adminViewTab" data-view="admin" role="tab" aria-selected="false" hidden', 'id="adminViewTab" data-view="admin" role="tab" aria-selected="true"').replace('dispatch-view-tab" id="adminViewTab"', 'dispatch-view-tab active" id="adminViewTab"').replace('dispatch-view-tab active" id="laborViewTab"', 'dispatch-view-tab" id="laborViewTab"');
const bar = topbar.slice(0, topbar.indexOf('<div class="dispatch-view-tabs"'));
const head = cut(html, '<div class="psv-head"><div><h2>Admin</h2>', '<div class="panel admin-lock"');
const toolbar = cut(html, '<div class="dash-toolbar">', '<div class="dash-edit-bar"');
const panelOf = (id, next, span) => { let p = cut(html, `data-panel="${id}"`, next); p = '<div class="panel" ' + p.slice(0, p.lastIndexOf('<div class="panel"')); return p.replace('<div class="panel"', `<div class="panel" style="grid-column: span ${span}"`); };
const others = [
  panelOf('admins', '<div class="panel" data-panel="people">', 6),
  panelOf('laborers', '<div class="panel" data-panel="chartJobs">', 6),
  panelOf('pending', '<div class="panel" data-panel="textTracker">', 6),
  panelOf('settings', '<div class="panel" data-panel="crewText">', 6)
];
let panel = cut(html, '<div class="panel" data-panel="attendance">', '<div class="panel" data-panel="settings">').replace('<div class="panel" data-panel="attendance">', '<div class="panel collapsed" data-panel="attendance" style="grid-column: span 12">');
panel = panel.replace('</div></div>\n      <div class="logistics-note" id="atRulesNote">', '<button type="button" class="dash-collapse" aria-expanded="false" title="Expand">&#9662;</button></div></div>\n      <div class="logistics-note" id="atRulesNote">');
const script = cut(html, '/* ---------- Admin > Employee stats', "document.getElementById('seniorRefresh')");
const lib = (await read('lib/attendance.mjs')).replace(/^export /gm, '');
const mock = await read('sandbox/attendance-mock.js');
const sample = `
const fill = (id, rows) => { const el = document.getElementById(id); if (el) el.innerHTML = rows; };
fill('adminUserList', ['Jesse Pickar|Senior admin', 'Dana Ortiz|Admin', 'Sam Weber|Admin'].map(r => { const [n, role] = r.split('|'); return '<li><div class="who">' + n + '<small>' + role + '</small></div></li>'; }).join(''));
fill('adminLaborList', ['Ana Lopez', 'Marta Cruz', 'Luis Rivera', 'Diego Flores', 'Rosa Vega'].map(n => '<li><div class="who">' + n + '<small>Crew · +1 206 555 01xx</small></div></li>').join(''));
fill('pendingList', '<li class="load-state">Nothing waiting.</li>');
document.getElementById('adminCount').textContent = '3 ADMINS'; document.getElementById('adminLaborCount').textContent = '5';`;
const out = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>A2Z Dispatch: Admin (attendance sandbox)</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'">
${styles}<style>.dash-grid{grid-auto-rows:auto!important;row-gap:16px!important}</style></head><body>
${bar}${tabs}
<div class="dispatch-view" id="adminDispatchView" style="display:block">${head}<div id="adminTools">${toolbar}
<div class="dash-grid" id="adminDash">${others[0]}
${others[1]}
${panel}
${others.slice(2).join('\n')}</div></div></div>
<div id="toast" style="position:fixed;bottom:16px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:8px;background:#222;color:#fff;display:none;z-index:9"></div>
<script>
${lib}
${mock}
const sessionEsc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fetchWithTimeout = async (url, opts) => { const data = await AT(opts && opts.body ? JSON.parse(opts.body) : null); return { ok: true, json: async () => data }; };
const BOARD_TZ = 'America/Los_Angeles';
const seniorWhen = v => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleString([], { timeZone: BOARD_TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const showToast = (m, bad) => { const t = document.getElementById('toast'); t.textContent = m; t.style.background = bad ? '#a32d2d' : '#222'; t.style.display = 'block'; clearTimeout(showToast.t); showToast.t = setTimeout(() => t.style.display = 'none', 2200); };
const adminBoardWorkers = () => [['Ana Lopez', '+12065550101'], ['Marta Cruz', '+12065550102'], ['Luis Rivera', '+12065550103'], ['Diego Flores', '+12065550104'], ['Rosa Vega', '+12065550105'], ['Noe Marin', '+12065550106']].map(([name, phone], i) => ({ id: 'w' + i, name, phone, roles: new Set(['Crew']) }));
${script}
${sample}
loadAttendance(true);
document.querySelector('[data-panel="attendance"] .dash-collapse').addEventListener('click', e => { const p = e.currentTarget.closest('.panel'); p.classList.toggle('collapsed'); e.currentTarget.setAttribute('aria-expanded', String(!p.classList.contains('collapsed'))); });
</script></body></html>`;
await writeFile(new URL('../sandbox/attendance-sandbox.html', import.meta.url), out);
console.log('sandbox/attendance-sandbox.html written', out.length, 'bytes');
