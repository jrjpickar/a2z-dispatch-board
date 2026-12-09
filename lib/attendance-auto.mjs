// Automatic attendance events from the board's own data. Pure: the caller loads rows.
//   Tardy:   clocked in more than graceMinutes after the worker's start time on that job.
//   No-show: on the job's crew, no clock in, and noShowAfterMinutes past the start time.
// Call offs are never guessed: dispatch logs those (or turns a no-show into a call off).
// Each result carries an autoKey (worker + job + day), so a sweep can run again and again
// without logging the same thing twice, and a manual override is never overwritten.
import { pacificToUtc, effectiveWorkerTimes } from './crew-text.mjs';

const digits = v => String(v || '').replace(/\D/g, '').slice(-10);
export const workerKeyOf = w => (w.id ? String(w.id) : digits(w.phone) ? 'phone:' + digits(w.phone) : '');
const sameWorker = (w, shift) => (w.id && shift.worker_key === String(w.id)) || (digits(w.phone) && digits(w.phone) === digits(shift.worker_phone))
  || (w.name && shift.worker_name && w.name.trim().toLowerCase() === shift.worker_name.trim().toLowerCase());

// jobs:   [{ job_id, data }]  from job_shared_state (active ones)
// shifts: [{ job_id, worker_key, worker_name, worker_phone, clockInAt }]
// canTrack(worker) -> true when the person uses the field app clock (others can't be judged by it)
export function detectEvents({ jobs, shifts, days, now = Date.now(), rules, canTrack = () => true }) {
  const out = [];
  for (const job of jobs) {
    const d = job.data || {};
    if (!days.includes(d.reportDate) || d.status === 'cancelled') continue;
    const crew = (Array.isArray(d.crew) ? d.crew : []).filter(w => w && typeof w === 'object' && w.name);
    for (const w of crew) {
      const key = workerKeyOf(w); if (!key || !canTrack(w)) continue;
      const times = effectiveWorkerTimes(d, w);
      const start = pacificToUtc(times.reportDate, times.reportTime);
      if (!Number.isFinite(start)) continue; // no start time, nothing to be late for
      const mine = shifts.filter(s => s.job_id === job.job_id && sameWorker(w, s)).map(s => Date.parse(s.clockInAt)).filter(Number.isFinite).sort((a, b) => a - b);
      const base = { autoKey: `${key}|${job.job_id}|${d.reportDate}`, key, name: w.name, phone: w.phone || '', date: d.reportDate, jobId: job.job_id, jobName: d.jobAddress || '' };
      if (mine.length) {
        const late = Math.round((mine[0] - start) / 60000);
        if (late > rules.graceMinutes) out.push({ ...base, type: 'tardy', detail: `Clocked in ${late} min after the ${times.reportTime} start` });
      } else if (now >= start + rules.noShowAfterMinutes * 60000) {
        out.push({ ...base, type: 'no_show', detail: `No clock in ${rules.noShowAfterMinutes}+ min after the ${times.reportTime} start` });
      }
    }
  }
  return out;
}
