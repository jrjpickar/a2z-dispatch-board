import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { PGlite } from '@electric-sql/pglite';

const pg = new PGlite();
function adapter(database) {
  const sql = async (strings, ...values) => (await database.query(strings.reduce((query, part, i) => query + (i ? '$' + i : '') + part, ''), values)).rows;
  sql.json = JSON.stringify;
  sql.begin = callback => database.transaction(tx => callback(adapter(tx)));
  return sql;
}
const sql = adapter(pg);
await sql`create table dispatch_settings (key text primary key, value jsonb not null, updated_by text not null default '', updated_at timestamptz not null default now())`;
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema: async () => {} } });
process.env.JOB_LOG_PUSH_SECRET = 'test-payroll-secret';
process.env.SESSION_SECRET = 'test-payroll-session-secret';
const { default: handler } = await import('../netlify/functions/payroll-sheet.mjs');
const { signSession } = await import('../lib/session.mjs');
const token = signSession({ id: 'payroll-test', name: 'Payroll Test', email: 'jesse@a2zcs.net' }, 'user_id');
const url = name => `https://docs.google.com/spreadsheets/d/${name}/edit`;
const push = async (name, dates, secret = 'test-payroll-secret') => handler(new Request('https://board.test/api/payroll-sheet', {
  method: 'POST', headers: { 'x-make-secret': secret }, body: JSON.stringify({ url: url(name), ...dates })
}));
const read = async () => (await handler(new Request('https://board.test/api/payroll-sheet', { headers: { 'x-a2z-session': token } }))).json();

const first = { url: url('first'), weekOf: '2026-12-07', weekEnding: '2026-12-12', title: 'Payroll' };
test('the existing single-sheet setting survives and older weeks can be backfilled', async () => {
  assert.deepEqual(await read(), { ok: true, payroll: null, previousPayroll: null });
  await sql`insert into dispatch_settings (key, value, updated_at) values ('payrollSheet', ${sql.json(first)}, '2026-12-08T18:30:00Z')`;
  const legacy = await read();
  assert.equal(legacy.payroll.url, first.url);
  assert.equal(legacy.payroll.updatedAt, '2026-12-08T18:30:00.000Z');
  assert.equal(legacy.previousPayroll, null);
  assert.equal((await push('older', { weekRange: '11/30/2026-12/05/2026' })).status, 200);
  const backfilled = await read();
  assert.equal(backfilled.payroll.url, first.url);
  assert.equal(backfilled.previousPayroll.url, url('older'));
  assert.equal(backfilled.payroll.updatedAt, legacy.payroll.updatedAt);
});

test('same-week retries and corrected previous sheets retain separate periods', async () => {
  const response = await push('current', { weekRange: 'A2Z Weekly Hours - 12/14/2026-12/19/2026' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).saved.weekRange, '12/14/2026-12/19/2026');
  await push('current-revised', { weekEnding: '2026-12-19' });
  await push('previous-revised', { weekOf: '12/07/2026' });
  const data = await read();
  assert.equal(data.payroll.url, url('current-revised'));
  assert.equal(data.previousPayroll.url, url('previous-revised'));
  assert.equal(data.payroll.weekStart, '2026-12-14');
  assert.equal(data.previousPayroll.weekStart, '2026-12-07');
  const old = await push('too-old', { weekOf: '2026-11-30' });
  assert.equal((await old.json()).saved, null);
  assert.deepEqual(await read(), data);
});

test('concurrent new and previous week pushes are retained, including across New Year', async () => {
  await sql`delete from dispatch_settings where key = 'payrollSheet'`;
  await Promise.all([
    push('january', { weekRange: '01/04/2027-01/09/2027' }),
    push('december', { weekRange: '12/28-01/02/2027' })
  ].map(async response => assert.equal((await response).status, 200)));
  const data = await read();
  assert.equal(data.payroll.url, url('january'));
  assert.equal(data.previousPayroll.url, url('december'));
  assert.equal(data.previousPayroll.weekStart, '2026-12-28');
  await push('skipped-week', { weekOf: '2027-01-18' });
  assert.equal((await read()).previousPayroll, null);
  await push('backfill', { weekOf: '2027-01-11' });
  assert.equal((await read()).previousPayroll.url, url('backfill'));
});

test('legacy Make requests without dates still update the receipt week', async () => {
  await sql`delete from dispatch_settings where key = 'payrollSheet'`;
  assert.equal((await push('undated', {})).status, 200);
  const first = await read();
  assert.match(first.payroll.weekStart, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(first.payroll.weekStart + 'T00:00:00Z').getUTCDay(), 1);
  await push('undated-revised', {});
  const revised = await read();
  assert.equal(revised.payroll.url, url('undated-revised'));
  assert.equal(revised.payroll.weekStart, first.payroll.weekStart);
  assert.equal(revised.previousPayroll, null);
});

test('Make secret and signed-session requirements remain in place', async () => {
  assert.equal((await push('unauthorized', { weekOf: '2027-01-25' }, 'wrong')).status, 401);
  assert.equal((await handler(new Request('https://board.test/api/payroll-sheet'))).status, 401);
});

test('the payroll toggle uses the cached pair and updates the link, iframe, and empty state', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('// Weekly payroll: both cached'), html.indexOf("document.getElementById('jobLogRange').addEventListener"));
  const elements = new Map();
  for (const id of ['payrollCurrentBtn', 'payrollPreviousBtn', 'eodDoneSub', 'payrollMeta', 'payrollFrame', 'payrollOpen']) {
    elements.set(id, {
      addEventListener(type, callback) { this[type] = callback; },
      setAttribute(name, value) { this[name] = value; },
      getAttribute(name) { return this[name]; },
      removeAttribute(name) { delete this[name]; }
    });
  }
  const element = id => elements.get(id);
  let reads = 0, previous = { url: url('previous'), weekOf: '2026-12-07' };
  const context = { document: { getElementById: element }, eodSubTab: 'payroll', fetchWithTimeout: async () => {
    reads++;
    return Response.json({ ok: true, payroll: { url: url('current'), weekOf: '2026-12-14' }, previousPayroll: previous });
  } };
  await runInNewContext(source + '\nrenderPayrollView();', context);
  assert.equal(element('payrollFrame').src, url('current'));
  element('payrollPreviousBtn').click();
  assert.equal(element('payrollFrame').src, url('previous'));
  assert.equal(element('payrollOpen').href, url('previous'));
  assert.equal(element('payrollPreviousBtn')['aria-pressed'], 'true');
  assert.equal(element('payrollCurrentBtn')['aria-pressed'], 'false');
  element('payrollCurrentBtn').click();
  assert.equal(element('payrollFrame').src, url('current'));
  assert.equal(reads, 1);
  previous = null;
  await runInNewContext('payrollState = null; renderPayrollView();', context);
  element('payrollPreviousBtn').click();
  assert.equal(element('payrollFrame').src, undefined);
  assert.equal(element('payrollOpen').hidden, true);
  assert.match(element('payrollMeta').textContent, /No previous-week/);
});

test.after(async () => { await pg.close(); });
