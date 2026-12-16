// Attendance strikes. Pure logic, shared by the Admin panel (via /api/attendance)
// and by the sandbox page, so what you tweak is what the board uses.
//
// Defaults (Jesse):
//   Tardy:    two tardies = one strike (for the first one), then one strike per tardy.
//   Call off: one strike.   No-show: two strikes.
//   3 strikes = at the limit.  Strikes reset every 90 days; older events stay as history.
//
// Reset modes:
//   rolling: an event counts for 90 days after it happened.
//   cycle:   fixed 90 day periods counted from cycleStart; a new period starts at 0.
export const EVENT_LABELS = { tardy: 'Tardy', call_off: 'Call off', no_show: 'No-show', other: 'Other' };
export const EVENT_TYPES = Object.keys(EVENT_LABELS);
export const isOtherStrikes = n => Number.isInteger(n) && n >= 0 && n <= 3;
export const DEFAULT_RULES = Object.freeze({
  tardiesForFirstStrike: 2, // this many tardies earn the first tardy strike
  strikesPerExtraTardy: 1,  // each tardy after that
  callOff: 1,
  noShow: 2,
  limit: 3,
  windowDays: 90,
  mode: 'rolling',
  cycleStart: '',           // YYYY-MM-DD, used by cycle mode
  autoEnabled: true,        // the board logs tardies and no-shows from the clock
  graceMinutes: 5,          // clock in this late or less is on time
  noShowAfterMinutes: 60    // no clock in this long after start = no-show
});
const DAY = 86400000;
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !isNaN(Date.parse(v + 'T00:00:00Z'));
const toMs = d => Date.parse(d + 'T00:00:00Z');
const fromMs = ms => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d, n) => fromMs(toMs(d) + n * DAY);
const int = (v, min, max, fallback) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };

// Accepts whatever was saved or sent; returns a complete, safe rule set.
export function normalizeRules(input) {
  const r = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_RULES;
  return {
    tardiesForFirstStrike: int(r.tardiesForFirstStrike, 1, 20, d.tardiesForFirstStrike),
    strikesPerExtraTardy: int(r.strikesPerExtraTardy, 0, 10, d.strikesPerExtraTardy),
    callOff: int(r.callOff, 0, 10, d.callOff),
    noShow: int(r.noShow, 0, 10, d.noShow),
    limit: int(r.limit, 1, 20, d.limit),
    windowDays: int(r.windowDays, 1, 730, d.windowDays),
    mode: r.mode === 'cycle' ? 'cycle' : 'rolling',
    cycleStart: isDate(r.cycleStart) ? r.cycleStart : '',
    autoEnabled: r.autoEnabled === undefined ? d.autoEnabled : r.autoEnabled === true || r.autoEnabled === 'true',
    graceMinutes: int(r.graceMinutes, 0, 120, d.graceMinutes),
    noShowAfterMinutes: int(r.noShowAfterMinutes, 15, 480, d.noShowAfterMinutes)
  };
}

// Other events carry their own strike count. Voided events are ignored by the caller.
const clean = events => (Array.isArray(events) ? events : [])
  .filter(e => EVENT_TYPES.includes(e?.type) && isDate(e?.date))
  .sort((a, b) => a.date.localeCompare(b.date) || String(a.id ?? '').localeCompare(String(b.id ?? ''), undefined, { numeric: true }));

// The span [start, end] (inclusive) whose events count on `today`.
export function activeWindow(rules, today) {
  if (rules.mode === 'cycle' && rules.cycleStart) {
    const len = rules.windowDays;
    const n = Math.floor((toMs(today) - toMs(rules.cycleStart)) / DAY / len);
    const start = addDays(rules.cycleStart, n * len); // before the anchor this is an earlier period
    return { start, end: addDays(start, len - 1), resetsOn: addDays(start, len) };
  }
  const start = addDays(today, -(rules.windowDays - 1));
  return { start, end: today, resetsOn: null };
}

// Strikes each event adds, in order, inside one counting span. A tardy's strike depends on how many came before it.
function strikeRun(events, rules) {
  let tardies = 0;
  return new Map(events.map(e => {
    let strikes;
    if (e.type === 'tardy') {
      tardies += 1;
      strikes = tardies === rules.tardiesForFirstStrike ? 1 : tardies > rules.tardiesForFirstStrike ? rules.strikesPerExtraTardy : 0;
    } else if (e.type === 'other') {
      strikes = isOtherStrikes(e.otherStrikes) ? e.otherStrikes : 0;
    } else strikes = e.type === 'call_off' ? rules.callOff : rules.noShow;
    return [e, strikes];
  }));
}

// One employee. Returns the live strike count plus every event with whether it still counts.
export function summarize(events, rulesInput, today) {
  const rules = normalizeRules(rulesInput);
  const all = clean(events);
  const win = activeWindow(rules, today);
  const counting = all.filter(e => e.date >= win.start && e.date <= win.end);
  const run = strikeRun(counting, rules);
  const strikes = [...run.values()].reduce((sum, n) => sum + n, 0);
  const rows = all.map(e => ({ ...e, counts: run.has(e), strikes: run.get(e) ?? 0 }));
  // Next day an event drops off (rolling) or the period resets (cycle).
  let resetsOn = win.resetsOn;
  if (rules.mode === 'rolling') {
    const first = counting.find(e => e.type !== 'other' || run.get(e) > 0);
    if (first) resetsOn = addDays(first.date, rules.windowDays);
  }
  const tardies = counting.filter(e => e.type === 'tardy').length;
  return {
    strikes,
    status: strikes >= rules.limit ? 'limit' : strikes >= rules.limit - 1 && strikes > 0 ? 'warning' : 'ok',
    counts: { tardy: tardies, call_off: counting.filter(e => e.type === 'call_off').length, no_show: counting.filter(e => e.type === 'no_show').length },
    window: { start: win.start, end: win.end },
    resetsOn,
    events: rows.reverse(), // newest first; counts=false rows are history
    historyCount: all.length - counting.length
  };
}
