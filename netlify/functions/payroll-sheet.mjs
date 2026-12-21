// Weekly payroll Google Sheet for EOD Done > Weekly payroll.
//   POST /api/payroll-sheet   (Make, header x-make-secret = JOB_LOG_PUSH_SECRET)
//        body: { url, weekRange?, weekOf?, weekEnding?, title? } -> updates that payroll week.
//   GET  /api/payroll-sheet   (any signed-in user) -> { ok, payroll, previousPayroll }
// Stored in dispatch_settings under key "payrollSheet" (no schema change).
import { db, ensureSchema } from './db.mjs';
import { json, errorResponse } from '../../lib/http.mjs';
import { requireSession, secretMatches } from '../../lib/session.mjs';
const SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/i;
const day = v => { const s = String(v ?? '').trim(); const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s) || null;
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const u = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); return u ? `${u[3]}-${u[1].padStart(2, '0')}-${u[2].padStart(2, '0')}` : ''; };
// weekRange like "11/09-11/14" (or "11/9/2026-11/14/2026"): year defaults to this year, rolling back/forward around New Year.
function range(v) {
  const m = /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*[-\u2013to ]+\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/.exec(String(v ?? ''));
  if (!m) return { weekOf: '', weekEnding: '' };
  const yr = y => y ? (y.length === 2 ? 2000 + +y : +y) : 0, now = new Date();
  const mo1 = +m[1], mo2 = +m[4];
  let y1 = yr(m[3]) || (m[6] ? yr(m[6]) - (mo2 < mo1 ? 1 : 0) : now.getUTCFullYear());
  if (!m[3] && !m[6] && mo1 - 1 > now.getUTCMonth() + 6) y1--;
  if (!m[3] && !m[6] && mo1 - 1 < now.getUTCMonth() - 6) y1++;
  const y2 = yr(m[6]) || (mo2 < mo1 ? y1 + 1 : y1), p2 = n => String(n).padStart(2, '0');
  return { weekOf: `${y1}-${p2(mo1)}-${p2(m[2])}`, weekEnding: `${y2}-${p2(mo2)}-${p2(m[5])}` };
}

// Payroll weeks start on Monday in the board's Pacific time zone.
function monday(date) {
  const iso = day(date), d = new Date(iso + 'T00:00:00Z');
  if (!iso || !Number.isFinite(+d) || d.toISOString().slice(0, 10) !== iso) return '';
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  return d.toISOString().slice(0, 10);
}
function record(value, updatedAt) {
  if (!value?.url) return null;
  const at = new Date(value.updatedAt || updatedAt);
  const receivedDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  const weekStart = monday(value.weekOf) || monday(value.weekEnding) || monday(value.weekStart) || monday(receivedDate);
  return { ...value, weekStart, updatedAt: at.toISOString() };
}
function readCache(row) {
  const v = row && (typeof row.value === 'string' ? JSON.parse(row.value) : row.value);
  // The original setting contains a single sheet, with its timestamp on the row.
  return { current: record(v?.current || v, row?.updated_at), previous: record(v?.previous, row?.updated_at) };
}
function updateCache(cache, value) {
  const byWeek = new Map();
  for (const sheet of [cache.previous, cache.current, value]) if (sheet) byWeek.set(sheet.weekStart, sheet);
  const [current] = [...byWeek.values()].sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const previousDate = new Date(current.weekStart + 'T00:00:00Z');
  previousDate.setUTCDate(previousDate.getUTCDate() - 7);
  return { current, previous: byWeek.get(previousDate.toISOString().slice(0, 10)) || null };
}
export default async function handler(request) {
  try {
    if (request.method === 'POST') {
      const expected = process.env.JOB_LOG_PUSH_SECRET || '';
      if (!expected) return json({ ok: false, error: 'Set JOB_LOG_PUSH_SECRET in Netlify first.' }, 503);
      if (!secretMatches(request.headers.get('x-make-secret') || '', expected)) return json({ ok: false, error: 'Wrong x-make-secret' }, 401);
      let body; try { body = JSON.parse(await request.text()); } catch { return json({ ok: false, error: 'Body must be JSON.' }, 400); }
      const get = k => { const key = Object.keys(body || {}).find(x => x.toLowerCase().replace(/[^a-z]/g, '') === k.toLowerCase()); return key ? body[key] : ''; };
      let url = String(get('url') || get('sheetUrl') || '').trim();
      if (!SHEET.test(url) && /^[\w-]{20,}$/.test(String(get('sheetId') || ''))) url = `https://docs.google.com/spreadsheets/d/${get('sheetId')}/edit`;
      if (!SHEET.test(url)) return json({ ok: false, error: 'url must be a https://docs.google.com/spreadsheets/d/... link.' }, 400);
      const rawRange = String(get('weekRange') || '').trim();
      const found = /\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s*[-\u2013]\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/.exec(rawRange);
      const value = { url: url.slice(0, 1000), weekOf: day(get('weekOf')), weekEnding: day(get('weekEnding')), weekRange: (found ? found[0].replace(/\s+/g, '') : rawRange).slice(0, 40), title: String(get('title') || '').slice(0, 120) };
      if (rawRange && !value.weekOf && !value.weekEnding) Object.assign(value, range(rawRange));
      const sql = db(); await ensureSchema(sql);
      const sheet = record(value, new Date());
      const retained = await sql.begin(async tx => {
        // Reserve the setting even on the first concurrent push; lock during read/modify/write.
        await tx`insert into dispatch_settings (key, value, updated_by) values ('payrollSheet', '{}'::jsonb, 'make') on conflict (key) do nothing`;
        const [row] = await tx`select value, updated_at from dispatch_settings where key = 'payrollSheet' for update`;
        const cache = updateCache(readCache(row), sheet);
        await tx`update dispatch_settings set value = ${tx.json(cache)}, updated_by = 'make', updated_at = now() where key = 'payrollSheet'`;
        return cache.current === sheet || cache.previous === sheet;
      });
      return json({ ok: true, saved: retained ? value : null });
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    await requireSession(request);
    const sql = db(); await ensureSchema(sql);
    const [row] = await sql`select value, updated_at from dispatch_settings where key = 'payrollSheet'`;
    const cache = readCache(row);
    return json({ ok: true, payroll: cache.current, previousPayroll: cache.previous });
  } catch (error) { return errorResponse(error); }
}
