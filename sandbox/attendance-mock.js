// Stand-in for /api/attendance in the sandbox page. Same strike code as production (lib/attendance.mjs),
// in-memory data, nothing leaves the page. Reload to reset.
const AT = (() => {
  const DAY = 864e5, iso = ms => new Date(ms).toISOString().slice(0, 10), today = iso(Date.now()), ago = n => iso(Date.now() - n * DAY);
  let rules = normalizeRules({}), nid = 1, lastCheck = new Date(Date.now() - 4 * 60000).toISOString();
  const W = [['Ana Lopez', '+12065550101'], ['Marta Cruz', '+12065550102'], ['Luis Rivera', '+12065550103'], ['Diego Flores', '+12065550104'], ['Rosa Vega', '+12065550105'], ['Noe Marin', '+12065550106']];
  const ev = (w, type, n, source, detail = '', note = '', jobName = '') => ({ id: String(nid++), w, type, date: ago(n), source, detail, note, jobName, originalType: null, voided: false });
  const events = [
    ev(0, 'tardy', 130, 'auto', 'Clocked in 14 min after the 07:00 start', '', '412 Alder St'), ev(0, 'no_show', 20, 'auto', 'No clock in 60+ min after the 07:00 start', '', '88 Pine Ave'),
    ev(0, 'tardy', 9, 'auto', 'Clocked in 22 min after the 06:30 start', '', '88 Pine Ave'),
    ev(1, 'tardy', 40, 'auto', 'Clocked in 9 min after the 07:00 start', '', '9 Cedar Ct'), ev(1, 'tardy', 12, 'auto', 'Clocked in 31 min after the 07:00 start', '', '9 Cedar Ct'),
    ev(1, 'call_off', 3, 'manual', '', 'Texted dispatch at 5:40 AM'),
    ev(2, 'call_off', 75, 'manual', '', 'Sick'), ev(3, 'tardy', 2, 'auto', 'Clocked in 11 min after the 07:00 start', '', '412 Alder St')
  ];
  const notes = [{ id: '1', w: 0, note: 'Car trouble this month. Talked 12/2, said bus until it is fixed.', by: 'Jesse Pickar', at: new Date(Date.now() - 6 * DAY).toISOString(), gone: false },
    { id: '2', w: 5, note: 'New hire, started 12/1. Good attitude.', by: 'Jesse Pickar', at: new Date(Date.now() - 8 * DAY).toISOString(), gone: false }];
  let nnid = 3;
  const view = r => {
    const by = new Map();
    for (const e of events.filter(e => !e.voided)) { const w = by.get(e.w) || []; w.push(e); by.set(e.w, w); }
    for (const n of notes.filter(n => !n.gone)) if (!by.has(n.w)) by.set(n.w, []);
    const employees = [...by].map(([i, list]) => ({ key: 'phone:' + W[i][1].slice(-10), name: W[i][0], phone: W[i][1], notes: notes.filter(n => n.w === i && !n.gone).map(n => ({ id: n.id, note: n.note, by: n.by, at: n.at })), ...summarize(list, r, today) }))
      .sort((a, b) => b.strikes - a.strikes || a.name.localeCompare(b.name));
    return { rules: r, today, employees, lastCheck, types: {}, senior: true };
  };
  const find = id => events.find(e => e.id === id);
  return async function api(body) {
    await new Promise(r => setTimeout(r, 120));
    if (!body) return view(rules);
    if (body.action === 'add_note') {
      const phone = body.worker ? body.worker.phone : body.phone, name = body.worker ? body.worker.name : body.name;
      let i = W.findIndex(w => w[1].slice(-10) === String(phone).slice(-10));
      if (i < 0) { W.push([name, phone]); i = W.length - 1; }
      notes.unshift({ id: String(nnid++), w: i, note: String(body.note), by: 'You (sandbox)', at: new Date().toISOString(), gone: false });
      return { ok: true, ...view(rules) };
    }
    if (body.action === 'delete_note') { notes.find(n => n.id === body.id).gone = true; return { ok: true, ...view(rules) }; }
    if (body.action === 'preview') return { ok: true, ...view(normalizeRules(body.rules)) };
    if (body.action === 'save_rules') { rules = normalizeRules(body.rules); return { ok: true, ...view(rules) }; }
    if (body.action === 'add_event') {
      let i = W.findIndex(w => w[1].slice(-10) === String(body.worker.phone).slice(-10));
      if (i < 0) { W.push([body.worker.name, body.worker.phone]); i = W.length - 1; }
      events.push({ id: String(nid++), w: i, type: body.type, date: body.date, source: 'manual', detail: '', note: body.note || '', jobName: '', originalType: null, otherStrikes: body.otherStrikes ?? null, voided: false });
    } else if (body.action === 'void_event') { find(body.id).voided = true; }
    else if (body.action === 'change_type') {
      const e = find(body.id);
      if (e.type !== body.type) e.originalType ||= e.type;
      e.type = body.type;
      e.otherStrikes = body.otherStrikes ?? null;
    }
    else if (body.action === 'run_auto') {
      lastCheck = new Date().toISOString();
      if (!events.some(e => e.w === 4)) events.push(ev(4, 'no_show', 0, 'auto', 'No clock in 60+ min after the 07:00 start', '', '21 Maple Rd'));
      return { ok: true, auto: { added: 1 }, lastCheck, ...view(rules) };
    }
    return { ok: true, ...view(rules) };
  };
})();
