// Google Sheets writer for the job cost sheet. Same sign in as the Estimating
// Desk (netlify/lib/cost-sheet-fill.js): a Google service account, env vars
// GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY (the same
// values the Desk uses work). The service account needs Editor access to the
// sheet: share the Drive folder the job cost sheets go in with its email.
import { createSign } from 'node:crypto';
import { TAB, RATES_TAB } from './job-cost-sheet.mjs';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const API = 'https://sheets.googleapis.com/v4/spreadsheets';
export function normalizePrivateKey(raw) {
  let k = String(raw || '').trim();
  if (!k) return '';
  if (!k.includes('BEGIN') && /^[A-Za-z0-9+/=\s]+$/.test(k)) {
    try { const d = Buffer.from(k, 'base64').toString('utf8'); if (d.includes('BEGIN') || d.trim().startsWith('{')) k = d.trim(); } catch {}
  }
  if (k.startsWith('{')) { try { k = JSON.parse(k).private_key || k; } catch {} }
  return k.replace(/^["']+|["']+$/g, '').replace(/\\n/g, '\n').replace(/\r/g, '').trim() + '\n';
}
export function serviceAccount(env = process.env) {
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL, key = normalizePrivateKey(env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY);
  return email && key.includes('BEGIN') ? { email, key } : null;
}
const b64u = s => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
let cached = null;
async function accessToken(fetchImpl) {
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const sa = serviceAccount();
  if (!sa) throw Object.assign(new Error("GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY aren't set in Netlify."), { code: 'config' });
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iss: sa.email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }))}`;
  const sig = createSign('RSA-SHA256').update(input).sign(sa.key).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${input}.${sig}` }) });
  if (!res.ok) throw new Error(`token exchange failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  cached = { token: body.access_token, exp: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return cached.token;
}
export function explainSheetError(err) {
  const m = String(err?.message || err);
  if (err?.code === 'config') return m;
  if (/DECODER|PEM|asn1|private key|sign/i.test(m)) return "The service account private key in Netlify can't be read. Re-paste GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY and redeploy.";
  if (/invalid_grant|invalid_client|token exchange failed/i.test(m)) return 'Google rejected the service account sign in. Check GOOGLE_SERVICE_ACCOUNT_EMAIL and the key.';
  if (/SERVICE_DISABLED|accessNotConfigured|has not been used/i.test(m)) return "The Google Sheets API isn't turned on for the service account's Google Cloud project.";
  if (/\(404\)|NOT_FOUND/i.test(m)) return "The job cost sheet wasn't found, or it isn't shared with the service account.";
  if (/\(403\)|PERMISSION_DENIED/i.test(m)) return `The service account (${serviceAccount()?.email || 'its email'}) can't edit this sheet. Share the job cost folder with it as Editor.`;
  return m.slice(0, 200);
}

const rgb = hex => ({ red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 });
const FORMATS = {
  title: [{ backgroundColor: rgb('#2f5597'), horizontalAlignment: 'CENTER', textFormat: { foregroundColor: rgb('#ffffff'), bold: true, fontSize: 12 } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.horizontalAlignment,userEnteredFormat.textFormat'],
  subtitle: [{ horizontalAlignment: 'CENTER', textFormat: { italic: true, fontSize: 8 } }, 'userEnteredFormat.horizontalAlignment,userEnteredFormat.textFormat'],
  band: [{ backgroundColor: rgb('#2f5597'), horizontalAlignment: 'CENTER', textFormat: { foregroundColor: rgb('#ffffff'), bold: true } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.horizontalAlignment,userEnteredFormat.textFormat'],
  accent: [{ backgroundColor: rgb('#f4801f'), horizontalAlignment: 'CENTER', textFormat: { foregroundColor: rgb('#ffffff'), bold: true } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.horizontalAlignment,userEnteredFormat.textFormat'],
  header: [{ backgroundColor: rgb('#d9e1f2'), horizontalAlignment: 'CENTER', textFormat: { bold: true, fontSize: 9 } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.horizontalAlignment,userEnteredFormat.textFormat'],
  total: [{ backgroundColor: rgb('#d9e1f2'), textFormat: { bold: true } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold'],
  grand: [{ backgroundColor: rgb('#ffe699'), textFormat: { bold: true } }, 'userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold'],
  strong: [{ textFormat: { bold: true } }, 'userEnteredFormat.textFormat.bold'],
  note: [{ textFormat: { italic: true, foregroundColor: rgb('#666666'), fontSize: 9 } }, 'userEnteredFormat.textFormat.italic,userEnteredFormat.textFormat.foregroundColor,userEnteredFormat.textFormat.fontSize'],
  input: [{ textFormat: { foregroundColor: rgb('#1f4e9e') } }, 'userEnteredFormat.textFormat.foregroundColor'],
  money: [{ numberFormat: { type: 'CURRENCY', pattern: '$#,##0.00' } }, 'userEnteredFormat.numberFormat'],
  hours: [{ numberFormat: { type: 'NUMBER', pattern: '0.0' } }, 'userEnteredFormat.numberFormat'],
  number: [{ numberFormat: { type: 'NUMBER', pattern: '0.##' } }, 'userEnteredFormat.numberFormat'],
  pct: [{ numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'userEnteredFormat.numberFormat']
};
// Background and bold first, then number formats and font colors on top.
const ORDER = ['title', 'subtitle', 'band', 'accent', 'header', 'total', 'grand', 'strong', 'note', 'input', 'money', 'hours', 'number', 'pct'];

// Writes the built sheet into spreadsheet fileId. Returns { url, rows, ratesAdded }.
export async function writeJobCostSheet(fileId, built, { fetchImpl = fetch } = {}) {
  const token = await accessToken(fetchImpl);
  const base = `${API}/${encodeURIComponent(fileId)}`;
  const call = async (path, method = 'GET', body) => {
    const res = await fetchImpl(base + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) throw new Error(`Sheets ${method} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  const meta = async () => (await call('?fields=sheets.properties(sheetId,title,index)')).sheets.map(s => s.properties);
  let tabs = await meta();
  const setup = [];
  if (!tabs.some(t => t.title === TAB)) {
    const lone = tabs.length === 1 && /^(Sheet1|Hoja 1|Untitled)$/i.test(tabs[0].title) ? tabs[0] : null;
    setup.push(lone ? { updateSheetProperties: { properties: { sheetId: lone.sheetId, title: TAB }, fields: 'title' } } : { addSheet: { properties: { title: TAB, index: 0 } } });
  }
  const newRates = !tabs.some(t => t.title === RATES_TAB);
  if (newRates) setup.push({ addSheet: { properties: { title: RATES_TAB } } });
  if (setup.length) { await call(':batchUpdate', 'POST', { requests: setup }); tabs = await meta(); }
  const sheetId = tabs.find(t => t.title === TAB).sheetId, ratesId = tabs.find(t => t.title === RATES_TAB).sheetId;

  // Clear the board's tab (values, formats, merges). The Pay Rates tab is left alone.
  await call(':batchUpdate', 'POST', { requests: [
    { unmergeCells: { range: { sheetId } } },
    { updateCells: { range: { sheetId }, fields: '*' } }
  ] });

  // Pay Rates: add any employee not listed yet (rate left blank to fill in).
  const quoted = `'${RATES_TAB}'`;
  const have = ((await call(`/values/${encodeURIComponent(quoted + '!A:A')}`)).values || []).map(r => String(r[0] || '').trim().toUpperCase());
  const missing = built.payRateNames.filter(n => !have.includes(n));
  const head = newRates || !have.length ? [['EMPLOYEE', 'RATE ($/HR)', 'NOTES']] : [];
  if (head.length || missing.length) {
    await call(`/values/${encodeURIComponent(quoted + '!A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values: [...head, ...missing.map(n => [n, '', 'Added by the dispatch board'])] });
  }

  await call(`/values/${encodeURIComponent(`'${TAB}'!A1`)}?valueInputOption=USER_ENTERED`, 'PUT', { values: built.rows });

  const requests = [];
  for (const kind of ORDER) for (const s of built.styles.filter(x => x.kind === kind)) {
    const [format, fields] = FORMATS[kind];
    requests.push({ repeatCell: { range: { sheetId, startRowIndex: s.r0, endRowIndex: s.r1 + 1, startColumnIndex: s.c0, endColumnIndex: s.c1 + 1 }, cell: { userEnteredFormat: format }, fields } });
  }
  for (const m of built.merges) requests.push({ mergeCells: { mergeType: 'MERGE_ALL', range: { sheetId, startRowIndex: m.r0, endRowIndex: m.r1 + 1, startColumnIndex: m.c0, endColumnIndex: m.c1 + 1 } } });
  [300, 100, 200].forEach((px, i) => requests.push({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px }, fields: 'pixelSize' } }));
  requests.push({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: 3, endIndex: built.cols }, properties: { pixelSize: 95 }, fields: 'pixelSize' } });
  if (newRates) {
    requests.push({ repeatCell: { range: { sheetId: ratesId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: FORMATS.header[0] }, fields: FORMATS.header[1] } });
    requests.push({ repeatCell: { range: { sheetId: ratesId, startColumnIndex: 1, endColumnIndex: 2, startRowIndex: 1 }, cell: { userEnteredFormat: FORMATS.money[0] }, fields: FORMATS.money[1] } });
    requests.push({ updateDimensionProperties: { range: { sheetId: ratesId, dimension: 'COLUMNS', startIndex: 0, endIndex: 3 }, properties: { pixelSize: 220 }, fields: 'pixelSize' } });
  }
  await call(':batchUpdate', 'POST', { requests });
  return { url: `https://docs.google.com/spreadsheets/d/${fileId}/edit`, rows: built.rows.length, ratesAdded: missing.length };
}
export function normalizeFileId(value) {
  const input = String(value || '').trim();
  const match = input.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  const id = match ? match[1] : input;
  return /^[a-zA-Z0-9_-]{20,}$/.test(id) ? id : '';
}
