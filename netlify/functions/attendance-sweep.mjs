// Logs tardies and no-shows from the field app clock (see attendance.mjs, lib/attendance-auto.mjs).
// Every 15 minutes; it only reads today's and yesterday's jobs and shifts.
import { retryOpportunityOutbox } from '../../lib/core-store.mjs';
import { db, ensureSchema } from './db.mjs';
import { runSweep } from './attendance.mjs';
export default async function handler() {
  try {
    const sql = db(); await ensureSchema(sql);
    const result = await runSweep(sql);
    if (result.added) console.log('Attendance sweep', JSON.stringify(result));
  } catch (error) { console.error('Attendance sweep failed', error); }
  await retryOpportunityOutbox();
  return new Response(null, { status: 204 });
}
export const config = { schedule: '*/15 * * * *' };
