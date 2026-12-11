import { shiftView, clockRules, pacificDay } from './field-clock.mjs';
// Shared by the worker app and dispatch's worker clock preview.
export async function workerClockState(sql, keys) {
  const [open] = await sql`select * from field_shifts where worker_key = any(${keys}) and clock_out is null order by created_at desc`;
  const recent = await sql`select * from field_shifts where worker_key = any(${keys}) and created_at > now() - interval '36 hours' order by created_at desc limit 10`;
  return { open: shiftView(open), recent: recent.map(shiftView), rules: clockRules(), day: pacificDay() };
}
