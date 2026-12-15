// Weekly payroll Google Sheet for EOD Done > Weekly payroll.
//   POST /api/payroll-sheet   (Make, header x-make-secret = JOB_LOG_PUSH_SECRET)
//        body: { url, weekOf?, weekEnding?, title? }  -> replaces the sheet shown on the board.
//   GET  /api/payroll-sheet   (any signed-in user)      -> { ok, payroll: {url, weekOf, weekEnding, title, updatedAt} | null }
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
  let y1 = yr(m[3]) || now.getUTCFullYear(); const mo1 = +m[1], mo2 = +m[4];
  if (!m[3] && mo1 - 1 > now.getUTCMonth() + 6) y1--;
  const y2 = yr(m[6]) || (mo2 < mo1 ? y1 + 1 : y1), p2 = n => String(n).padStart(2, '0');
  return { weekOf: `${y1}-${p2(mo1)}-${p2(m[2])}`, weekEnding: `${y2}-${p2(mo2)}-${p2(m[5])}` };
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
      const value = { url: url.slice(0, 1000), weekOf: day(get('weekOf')), weekEnding: day(get('weekEnding')), weekRange: String(get('weekRange') || '').trim().slice(0, 40), title: String(get('title') || '').slice(0, 120) };
      if (value.weekRange && !value.weekOf && !value.weekEnding) Object.assign(value, range(value.weekRange));
      const found = /\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s*[-\u2013]\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/.exec(value.weekRange);
      if (found) value.weekRange = found[0].replace(/\s+/g, '');  // "A2Z Weekly Hours - 12/14-12/19" -> "12/14-12/19"
      const sql = db(); await ensureSchema(sql);
      await sql`insert into dispatch_settings (key, value, updated_by, updated_at) values ('payrollSheet', ${sql.json(value)}, 'make', now())
        on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`;
      return json({ ok: true, saved: value });
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    await requireSession(request);
    const sql = db(); await ensureSchema(sql);
    const [row] = await sql`select value, updated_at from dispatch_settings where key = 'payrollSheet'`;
    const v = row && (typeof row.value === 'string' ? JSON.parse(row.value) : row.value);
    return json({ ok: true, payroll: v?.url ? { ...v, updatedAt: row.updated_at } : null });
  } catch (error) { return errorResponse(error); }
}
