import { json, readDenied } from '../../lib/http.mjs';
import { searchCompletedDemoJobs } from '../../lib/ghl.mjs';
// Comeback booking: find the parent opportunity among COMPLETED contract (Demo) jobs.
// One GHL search per request (?q=address, client or phone, 2+ characters), never the whole list.
export default async function handler(request) {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  const denied = await readDenied(request);
  if (denied) return denied;
  const q = (new URL(request.url).searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) return json({ ok: true, jobs: [] });
  try { return json({ ok: true, jobs: await searchCompletedDemoJobs(q) }, 200, { 'cache-control': 'private, max-age=30' }); }
  catch (error) { console.error('Completed demo job search failed', error); return json({ ok: false, jobs: [], error: 'Could not search completed jobs in GHL. Try again.' }, 502); }
}
