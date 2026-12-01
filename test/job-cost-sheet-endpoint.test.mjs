import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { writeJobCostSheet } from '../lib/google-sheets.mjs';
import { buildJobCostSheet } from '../lib/job-cost-sheet.mjs';
test('sheet writer: makes the tabs, keeps Pay Rates, adds only missing names, writes rows and formats', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'sa@test.iam.gserviceaccount.com';
  process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const calls = [];
  let tabs = [{ sheetId: 0, title: 'Sheet1', index: 0 }, { sheetId: 5, title: 'Pay Rates', index: 1 }];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url), body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ u, method: init.method || 'GET', body });
    if (u.includes('oauth2')) return Response.json({ access_token: 't', expires_in: 3600 });
    if (u.includes('?fields=sheets')) return Response.json({ sheets: tabs.map(p => ({ properties: p })) });
    if (u.endsWith(':batchUpdate')) {
      for (const r of body.requests) {
        if (r.updateSheetProperties) tabs[0].title = r.updateSheetProperties.properties.title;
        if (r.addSheet) tabs.push({ sheetId: tabs.length + 7, title: r.addSheet.properties.title });
      }
      return Response.json({});
    }
    if (u.includes('Pay%20Rates') && (init.method || 'GET') === 'GET') return Response.json({ values: [['EMPLOYEE'], ['ANA']] });
    return Response.json({});
  };
  const data = { jobCostDays: { '2026-11-30': { total: 1, crew: [{ name: 'Ana', hours: 8 }, { name: 'Luis', hours: 8 }] } } };
  const built = buildJobCostSheet(data, { rates: { laborRate: 50, dumpsterRate: 850, overheadPct: 10 } });
  const out = await writeJobCostSheet('x'.repeat(30), built, { fetchImpl });
  assert.ok(tabs.some(t => t.title === 'Job Cost') && tabs.filter(t => t.title === 'Pay Rates').length === 1);
  const append = calls.find(c => c.u.includes(':append'));
  assert.deepEqual(append.body.values, [['LUIS', '', 'Added by the dispatch board']]);
  assert.equal(out.ratesAdded, 1);
  const put = calls.find(c => c.method === 'PUT');
  assert.match(put.u, /valueInputOption=USER_ENTERED/); assert.equal(put.body.values.length, built.rows.length);
  const clear = calls.filter(c => c.u.endsWith(':batchUpdate'))[1];
  assert.ok(clear.body.requests.some(r => r.updateCells?.fields === '*'));
  const formats = calls.filter(c => c.u.endsWith(':batchUpdate')).at(-1);
  assert.ok(formats.body.requests.some(r => r.mergeCells) && formats.body.requests.some(r => r.repeatCell?.cell.userEnteredFormat.numberFormat));
  assert.ok(formats.body.requests.every(r => !r.repeatCell || !r.repeatCell.fields.includes('(')));
});
