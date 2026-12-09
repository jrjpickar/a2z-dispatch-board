// Job cost tally (A2Z's own cost on a job, not the price to the customer).
// Each EOD sheet carries the day's cost inputs; the server recalculates every
// number here so the stored totals never trust the browser's math.
//   Labor: crew hours x $50 an hour. Man days: workers with hours on the sheet.
//   Dumpsters: $850 each (drive time, fuel, insurance and dump fee included).
//   Equipment rental and material purchases: dollar lines.
//   Admin overhead contingency: 10% on top of the day's subtotal.
// These are the defaults. A senior admin can change them on the Admin page
// (dispatch_settings key jobCostRates); each sheet keeps the rates it was sent with.
export const JOB_COST_RATES = Object.freeze({ laborRate: 50, dumpsterRate: 850, overheadPct: 10 });
// Saved rates -> clean rates (anything missing or bad falls back to the default).
export function normalizeRates(value) {
  const v = value && typeof value === 'object' ? value : {};
  const pick = (k, max) => { const n = Number(v[k]); return v[k] !== '' && v[k] != null && Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 100) / 100 : JOB_COST_RATES[k]; };
  return { laborRate: pick('laborRate', 1000), dumpsterRate: pick('dumpsterRate', 100000), overheadPct: pick('overheadPct', 100) };
}
// For the Admin page save: throws a plain message on a bad value instead of falling back.
export function validateRates(input) {
  const out = {};
  for (const [k, label, max] of [['laborRate', 'Labor rate', 1000], ['dumpsterRate', 'Dumpster rate', 100000], ['overheadPct', 'Admin overhead %', 100]]) {
    const n = Number(input?.[k]);
    if (input?.[k] === '' || input?.[k] == null || !Number.isFinite(n) || n < 0 || n > max) throw new Error(`${label} must be a number from 0 to ${max}.`);
    out[k] = Math.round(n * 100) / 100;
  }
  return out;
}
export const JOB_COST_MAX_LINES = 10;
const money = n => Math.round(n * 100) / 100;
const amount = (v, max = 1e7) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(max, money(n)) : 0; };
const text = v => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 120);
const receiptId = v => /^rc-[a-f0-9]{32}$/.test(String(v || '')) ? String(v) : '';
const cleanLines = lines => (Array.isArray(lines) ? lines : [])
  .map(l => { const line = { description: text(l?.description), amount: amount(l?.amount) }; const r = receiptId(l?.receiptId); if (r) line.receiptId = r; return line; })
  .filter(l => l.amount > 0 || l.description).slice(0, JOB_COST_MAX_LINES);

// One EOD sheet's cost. crew: [{ hours }] as saved on the sheet summary.
export function sheetCost(input, crew, rates = JOB_COST_RATES) {
  const workers = (Array.isArray(crew) ? crew : []).filter(w => Number(w?.hours) > 0);
  const hours = money(workers.reduce((sum, w) => sum + Number(w.hours), 0));
  const dumpsters = Math.round(amount(input?.dumpsters, 500));
  const equipment = cleanLines(input?.equipment), materials = cleanLines(input?.materials);
  const labor = money(hours * rates.laborRate), dumpsterCost = money(dumpsters * rates.dumpsterRate);
  const equipmentTotal = money(equipment.reduce((s, l) => s + l.amount, 0)), materialsTotal = money(materials.reduce((s, l) => s + l.amount, 0));
  const subtotal = money(labor + dumpsterCost + equipmentTotal + materialsTotal);
  const overhead = money(subtotal * rates.overheadPct / 100);
  return { manDays: workers.length, hours, laborRate: rates.laborRate, labor, dumpsters, dumpsterRate: rates.dumpsterRate, dumpsterCost,
    equipment, equipmentTotal, materials, materialsTotal, subtotal, overheadPct: rates.overheadPct, overhead, total: money(subtotal + overhead) };
}

const SUM_KEYS = ['manDays', 'hours', 'labor', 'dumpsters', 'dumpsterCost', 'equipmentTotal', 'materialsTotal', 'subtotal', 'overhead', 'total'];
// A day's totals: every EOD sheet sent for that date added together. Also keeps
// each worker's hours and the cost lines, for the Google job cost sheet.
export function dayCost(sheets) {
  const out = Object.fromEntries(SUM_KEYS.map(k => [k, 0]));
  const crew = new Map(), equipment = [], materials = [];
  let count = 0, laborRate = null, dumpsterRate = null, overheadPct = null;
  for (const s of Array.isArray(sheets) ? sheets : []) {
    if (!s?.cost) continue;
    count++;
    for (const k of SUM_KEYS) out[k] = money(out[k] + (Number(s.cost[k]) || 0));
    for (const w of Array.isArray(s.crew) ? s.crew : []) {
      const h = Number(w?.hours) || 0, name = text(w?.name);
      if (!name || !(h > 0)) continue;
      const key = name.toLowerCase();
      crew.set(key, { name: crew.get(key)?.name || name, hours: money((crew.get(key)?.hours || 0) + h) });
    }
    equipment.push(...(s.cost.equipment || [])); materials.push(...(s.cost.materials || []));
    laborRate = s.cost.laborRate ?? laborRate; dumpsterRate = s.cost.dumpsterRate ?? dumpsterRate; overheadPct = s.cost.overheadPct ?? overheadPct;
  }
  return count ? { ...out, sheets: count, laborRate, dumpsterRate, overheadPct, crew: [...crew.values()], equipment, materials } : null;
}

// Extra costs added from the Job cost window (a rental or a receipt that came
// in on a day without an EOD sheet). Overhead is added the same way.
export function extraCost(input, by, rates = JOB_COST_RATES) {
  const type = input?.type === 'materials' ? 'materials' : input?.type === 'equipment' ? 'equipment' : '';
  if (!type) throw new Error('Pick equipment rental or material purchase');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input?.date || '')) || Number.isNaN(Date.parse(input.date + 'T12:00:00Z'))) throw new Error('Valid date required');
  const value = amount(input?.amount);
  if (!(value > 0)) throw new Error('Enter an amount over $0');
  const overhead = money(value * rates.overheadPct / 100);
  return { id: String(input.id || '').slice(0, 60) || `jc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    date: input.date, type, description: text(input.description), amount: value, overheadPct: rates.overheadPct, overhead, total: money(value + overhead),
    ...(receiptId(input.receiptId) ? { receiptId: receiptId(input.receiptId) } : {}), addedBy: text(by), addedAt: new Date().toISOString() };
}

// A job's cost to date: every day's EOD total plus the equipment and material costs added to
// the job. Same sum the board shows as "Job cost: $X to date".
export function jobCostTotal(data) {
  const days = Object.values(data?.jobCostDays || {}).reduce((sum, d) => sum + (Number(d?.total) || 0), 0);
  const extras = (Array.isArray(data?.jobCostExtras) ? data.jobCostExtras : []).reduce((sum, x) => sum + (Number(x?.total) || 0), 0);
  return money(days + extras);
}
