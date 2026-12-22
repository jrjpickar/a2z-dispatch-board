// Map pins for the KPI export (used by the Donut dispatch map). The pins are the
// Field App's own job_geocode rows, so an address is still looked up only once.
import { geocode, pacificDay, pickJobAddress } from './field-clock.mjs';

const parse = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);

// GHL names a contract job by its address, so the feed name wins over the saved details
// (same order as resolveJobAddress).
async function feedNames(sql) {
  const [row] = await sql`select data from dispatch_feed_cache where key = 'ghl-jobs'`;
  const list = parse(row?.data);
  return new Map((Array.isArray(list) ? list : []).filter(j => j?.id).map(j => [String(j.id), j.name || '']));
}

// jobId -> { lat, lng } for jobs whose saved pin still matches their address,
// plus the open jobs that have an address and no answer yet.
export async function loadPins(sql, rows, now = new Date()) {
  const [saved, names] = await Promise.all([sql`select job_id, address, lat, lng from job_geocode`, feedNames(sql)]);
  const byId = new Map(saved.map(r => [r.job_id, r]));
  const today = pacificDay(now), pins = new Map(), missing = [];
  for (const row of rows) {
    const data = parse(row.data) || {};
    const address = pickJobAddress(names.get(String(row.job_id)), data);
    if (!address) continue;
    const hit = byId.get(row.job_id);
    if (hit && hit.address === address) {
      if (hit.lat != null) pins.set(row.job_id, { lat: Number(hit.lat), lng: Number(hit.lng) });
      continue; // looked up before with no match: do not ask again
    }
    const last = data.reportEndDate || data.reportDate || '';
    if (row.active !== false && last >= today) missing.push({ jobId: row.job_id, address, date: data.reportDate || '' });
  }
  missing.sort((a, b) => a.date.localeCompare(b.date));
  return { pins, missing };
}

// Look up a few missing pins, one at a time (the free lookup services ask for about one a second).
let busy = false;
export async function fillPins(sql, missing, { limit = 8, lookup = geocode, pause = 1100 } = {}) {
  if (busy || !missing.length) return 0;
  busy = true;
  let saved = 0;
  try {
    for (const [i, job] of missing.slice(0, limit).entries()) {
      if (i && pause) await new Promise(done => setTimeout(done, pause));
      const { pin, retry } = await lookup(job.address);
      if (!pin && retry) continue; // a lookup service was down: the next export tries again
      await sql`insert into job_geocode (job_id, address, lat, lng, updated_at) values (${job.jobId}, ${job.address}, ${pin?.lat ?? null}, ${pin?.lng ?? null}, now())
        on conflict (job_id) do update set address = excluded.address, lat = excluded.lat, lng = excluded.lng, updated_at = now()`;
      saved++;
    }
  } finally { busy = false; }
  return saved;
}

// jobId -> how many people are clocked in on it now. An open punch older than a day is a forgotten one.
export async function clockedIn(sql) {
  const rows = await sql`select job_id, count(*)::int as n from field_shifts
    where clock_out is null and created_at > now() - interval '24 hours' group by job_id`;
  return new Map(rows.map(r => [r.job_id, Number(r.n)]));
}
