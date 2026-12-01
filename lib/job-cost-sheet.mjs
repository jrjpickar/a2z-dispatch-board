// Google job cost sheet, laid out like "Job Cost v2" (Brady / EWB example):
// weekly labor blocks (employee x day hours, pay rate, labor cost), labor
// totals, other job costs (dumpsters, rentals, materials, with receipt links),
// by category, then total job cost vs contract + change orders and profit.
//
// The board owns the "Job Cost" tab and rewrites it on every sync. Pay rates
// live on the "Pay Rates" tab, which the board never overwrites (it only adds
// missing names), so rates typed there stay and the formulas pick them up.
// Pay rates never show on the board itself.
//
// buildJobCostSheet is pure: rows of values and formulas plus abstract styles.
// lib/google-sheets.mjs turns that into Sheets API calls.
export const TAB = 'Job Cost';
export const RATES_TAB = 'Pay Rates';
const COLS = 11; // A:K
const L = i => String.fromCharCode(65 + i);
const at = (r, c) => `${L(c)}${r + 1}`;
const q = s => `"${String(s).replace(/"/g, '""')}"`;
const clean = s => String(s ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s*[—–]\s*/g, ' ').trim();
const mdy = ymd => { const [y, m, d] = ymd.split('-').map(Number); return `${m}/${d}/${y}`; };
const md = ymd => { const [, m, d] = ymd.split('-').map(Number); return `${m}/${d}`; };
const dow = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
function weekStart(ymd) { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); }

// rec: the job's shared state record. opts: { jobName, clientName, address, value,
// changeOrders: [{ name, value }], rates, receiptUrl: id => url, updatedAt, updatedBy }
export function buildJobCostSheet(rec, opts = {}) {
  const rates = opts.rates;
  const days = Object.entries(rec?.jobCostDays || {}).filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && v).sort(([a], [b]) => a.localeCompare(b));
  const extras = (Array.isArray(rec?.jobCostExtras) ? rec.jobCostExtras : []).filter(x => x && /^\d{4}-\d{2}-\d{2}$/.test(x.date));
  const rows = [], styles = [], merges = [];
  const add = (cells = [], style) => { const r = rows.length; rows.push(cells); if (style) styles.push({ r0: r, r1: r, c0: 0, c1: COLS - 1, kind: style }); return r; };
  const style = (r0, c0, r1, c1, kind) => styles.push({ r0, c0, r1, c1, kind });
  const band = (text, kind = 'band', width = COLS) => { const r = add([text]); merges.push({ r0: r, c0: 0, r1: r, c1: width - 1 }); style(r, 0, r, width - 1, kind); return r; };
  const line = (label, formula, kind = 'money', strong = false) => { const r = add([label, '', formula]); style(r, 2, r, 2, kind); if (strong) style(r, 0, r, 2, 'strong'); return r; };

  const allDates = [...new Set([...days.map(([d]) => d), ...extras.map(x => x.date)])].sort();
  const span = allDates.length ? `${md(allDates[0])} to ${mdy(allDates.at(-1))}` : 'no costs yet';
  band(clean([opts.clientName, opts.jobName].filter(Boolean).join(' | ')).toUpperCase() + ` | JOB COST (${span})`, 'title');
  band(clean([opts.address && opts.address !== opts.jobName ? opts.address : '', 'Hours and costs from the dispatch board EOD sheets', 'Pay rates from the Pay Rates tab',
    opts.updatedAt ? `Updated ${opts.updatedAt}${opts.updatedBy ? ' by ' + opts.updatedBy : ''}` : ''].filter(Boolean).join(' | ')), 'subtitle');
  add([]);
  band('RATES (change them on the dispatch board Admin page)', 'band', 4);
  const rBill = line('Bill rate ($/hr)', rates.laborRate);
  const rDump = line('Dumpster ($ each: drive time, fuel, insurance, dump fee)', rates.dumpsterRate);
  const rOver = line('Admin overhead contingency (%)', rates.overheadPct, 'number');
  const BILL = `$C$${rBill + 1}`, OVER = `$C$${rOver + 1}`;
  const mixed = days.some(([, v]) => (v.laborRate != null && v.laborRate !== rates.laborRate) || (v.dumpsterRate != null && v.dumpsterRate !== rates.dumpsterRate) || (v.overheadPct != null && v.overheadPct !== rates.overheadPct));
  if (mixed) { const r = add(['Some days were sent with older rates, so totals here can differ a little from the board.']); style(r, 0, r, COLS - 1, 'note'); }
  add([]);

  // ---- Weekly labor blocks ----
  const weeks = new Map();
  for (const [date, v] of days) if ((v.crew || []).length) { const w = weekStart(date); if (!weeks.has(w)) weeks.set(w, []); weeks.get(w).push([date, v]); }
  const weekHrs = [], weekCost = [], names = new Map();
  let manDays = 0, weekNo = 0;
  for (const [, wdays] of weeks) {
    weekNo++;
    const dates = wdays.map(([d]) => d);
    const width = 2 + dates.length + 2, hrsCol = 2 + dates.length, costCol = hrsCol + 1;
    band(`WEEK ${weekNo} | ${dow(dates[0]).toUpperCase()} ${md(dates[0])} TO ${dow(dates.at(-1)).toUpperCase()} ${mdy(dates.at(-1))}`, 'band', Math.max(width, 4));
    const h = add(['EMPLOYEE', 'RATE ($/HR)', ...dates.map(d => `${dow(d)} ${md(d)}`), 'TOTAL HRS', 'LABOR COST ($)']); style(h, 0, h, width - 1, 'header');
    const people = new Map();
    for (const [date, v] of wdays) for (const w of v.crew) {
      const key = w.name.toLowerCase();
      if (!people.has(key)) people.set(key, { name: w.name, hours: {} });
      people.get(key).hours[date] = (people.get(key).hours[date] || 0) + w.hours;
      names.set(key, w.name); manDays++;
    }
    const first = rows.length;
    for (const p of [...people.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rows.length;
      add([clean(p.name).toUpperCase(), `=IFERROR(VLOOKUP(A${r + 1},'${RATES_TAB}'!$A:$B,2,FALSE),"")`, ...dates.map(d => p.hours[d] || ''),
        `=SUM(${at(r, 2)}:${at(r, hrsCol - 1)})`, `=IF(${at(r, 1)}="","",${at(r, hrsCol)}*${at(r, 1)})`]);
      style(r, 1, r, 1, 'money'); style(r, 2, r, hrsCol, 'hours'); style(r, costCol, r, costCol, 'money'); style(r, 1, r, hrsCol - 1, 'input');
    }
    const last = rows.length - 1, t = rows.length;
    add(['TOTALS', '', ...dates.map((_, i) => `=SUM(${at(first, 2 + i)}:${at(last, 2 + i)})`), `=SUM(${at(first, hrsCol)}:${at(last, hrsCol)})`, `=SUM(${at(first, costCol)}:${at(last, costCol)})`]);
    style(t, 0, t, width - 1, 'total'); style(t, 2, t, hrsCol, 'hours'); style(t, costCol, t, costCol, 'money');
    weekHrs.push(at(t, hrsCol)); weekCost.push(at(t, costCol));
    add([]);
    const c = line(`Total labor cost ${md(dates[0])} to ${md(dates.at(-1))} (pay rates)`, `=${at(t, costCol)}`, 'money', true);
    line('Our bill rate ($/hr)', `=${BILL}`);
    const b = line('Billable labor @ bill rate', `=${at(t, hrsCol)}*${BILL}`, 'money', true);
    const g = line('Gross margin on labor', `=C${b + 1}-C${c + 1}`, 'money', true);
    line('Margin %', `=IF(C${b + 1}=0,"",C${g + 1}/C${b + 1})`, 'pct');
    line('Crew man days', wdays.reduce((s, [, v]) => s + v.crew.length, 0), 'number');
    add([]);
  }

  // ---- Labor totals ----
  band('LABOR TOTAL, ALL WEEKS', 'accent', 4);
  const lh = line('Total man-hours', weekHrs.length ? `=${weekHrs.join('+')}` : 0, 'hours', true);
  const lc = line('Total labor cost (actual paid, pay rates)', weekCost.length ? `=${weekCost.join('+')}` : 0, 'money', true);
  const lb = line('Total billable @ bill rate', `=C${lh + 1}*${BILL}`, 'money', true);
  const lg = line('Total gross margin', `=C${lb + 1}-C${lc + 1}`, 'money', true);
  line('Margin %', `=IF(C${lb + 1}=0,"",C${lg + 1}/C${lb + 1})`, 'pct');
  line('Crew man days', manDays, 'number');
  { const r = add(['Blank pay rates count as $0 in the actual labor cost. Fill them in on the Pay Rates tab.']); style(r, 0, r, COLS - 1, 'note'); }
  add([]);

  // ---- Other job costs ----
  band('OTHER JOB COSTS | DUMPSTERS, RENTALS, MATERIALS', 'band', 7);
  const oh = add(['DATE', 'CATEGORY', 'DESCRIPTION', 'QTY', 'UNIT RATE', 'COST ($)', 'RECEIPT']); style(oh, 0, oh, 6, 'header');
  const items = [];
  for (const [date, v] of days) {
    if (v.dumpsters > 0) items.push({ date, category: 'Dumpster', description: 'Dumpsters (drive time, fuel, insurance, dump fee)', qty: v.dumpsters, rate: v.dumpsterRate ?? rates.dumpsterRate });
    for (const l of v.equipment || []) items.push({ date, category: 'Rental', description: l.description, amount: l.amount, receiptId: l.receiptId });
    for (const l of v.materials || []) items.push({ date, category: 'Materials', description: l.description, amount: l.amount, receiptId: l.receiptId });
  }
  for (const x of extras) items.push({ date: x.date, category: x.type === 'equipment' ? 'Rental' : 'Materials', description: `${x.description || ''} (added)`.trim(), amount: x.amount, receiptId: x.receiptId });
  items.sort((a, b) => a.date.localeCompare(b.date));
  const oFirst = rows.length;
  for (const it of items) {
    const r = rows.length, link = it.receiptId && opts.receiptUrl ? `=HYPERLINK(${q(opts.receiptUrl(it.receiptId))},"Receipt")` : '';
    add([mdy(it.date), it.category, clean(it.description), it.qty ?? '', it.rate ?? '', it.qty != null ? `=D${r + 1}*E${r + 1}` : Number(it.amount) || 0, link]);
    style(r, 3, r, 3, 'number'); style(r, 4, r, 5, 'money'); style(r, 0, r, 4, 'input');
  }
  if (!items.length) add(['', '', 'No dumpsters, rentals or materials yet']);
  const oLast = rows.length - 1;
  const ot = add(['TOTAL OTHER JOB COSTS', '', '', '', '', `=SUM(F${oFirst + 1}:F${oLast + 1})`]); style(ot, 0, ot, 6, 'total'); style(ot, 5, ot, 5, 'money');
  add([]);
  const byCat = rows.length;
  add(['BY CATEGORY']); style(byCat, 0, byCat, 2, 'strong');
  const range = c => `${c}${oFirst + 1}:${c}${oLast + 1}`;
  const cats = [['Dumpsters', 'Dumpster'], ['Rentals', 'Rental'], ['Materials', 'Materials']].map(([label, key]) => line(label, `=SUMIF(${range('B')},${q(key)},${range('F')})`));
  line(`Total (ties to F${ot + 1})`, `=${cats.map(r => 'C' + (r + 1)).join('+')}`, 'money', true);
  add([]);

  // ---- Total job cost vs contract ----
  band('TOTAL JOB COST', 'band', 4);
  const tl = line('Labor @ bill rate (how the board counts labor)', `=C${lb + 1}`);
  const to = line('Other job costs (dumpsters, rentals, materials)', `=F${ot + 1}`);
  const ts = line('Subtotal', `=C${tl + 1}+C${to + 1}`);
  const tov = line('Admin overhead contingency', `=C${ts + 1}*${OVER}/100`);
  const tt = line('TOTAL JOB COST (matches the board)', `=C${ts + 1}+C${tov + 1}`, 'money', true); style(tt, 0, tt, 2, 'grand');
  const cv = line('Contract value (job value)', Number(opts.value) || 0);
  const coRows = (opts.changeOrders || []).map((co, i) => line(`Change order #${i + 1}: ${clean(co.name)}`, Number(co.value) || 0));
  const tc = line('TOTAL CONTRACT + CHANGE ORDERS', `=C${cv + 1}${coRows.map(r => '+C' + (r + 1)).join('')}`, 'money', true); style(tc, 0, tc, 2, 'total');
  const pr = line('PROFIT ON JOB', `=C${tc + 1}-C${tt + 1}`, 'money', true); style(pr, 0, pr, 2, 'grand');
  line('Margin %', `=IF(C${tc + 1}=0,"",C${pr + 1}/C${tc + 1})`, 'pct');
  add([]);
  band('USING ACTUAL PAID LABOR (PAY RATES)', 'accent', 4);
  const al = line('Actual labor cost', `=C${lc + 1}`);
  const ao = line('Other job costs + admin overhead', `=C${to + 1}*(1+${OVER}/100)`);
  const at2 = line('Total cost with actual labor', `=C${al + 1}+C${ao + 1}`, 'money', true);
  const ap = line('Profit with actual labor', `=C${tc + 1}-C${at2 + 1}`, 'money', true);
  line('Margin %', `=IF(C${tc + 1}=0,"",C${ap + 1}/C${tc + 1})`, 'pct');

  return { rows: rows.map(r => { const out = [...r]; while (out.length < COLS) out.push(''); return out.slice(0, COLS); }), styles, merges, cols: COLS,
    payRateNames: [...names.values()].sort((a, b) => a.localeCompare(b)).map(n => clean(n).toUpperCase()) };
}
