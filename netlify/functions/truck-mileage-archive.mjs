// Every night: truck mileage photos older than 10 days move to the archive blob store.
import { db, ensureSchema } from './db.mjs';
import { archiveMileagePhotos, mileageStores } from '../../lib/truck-mileage.mjs';
export default async function handler() {
  try {
    const sql = db(); await ensureSchema(sql);
    const result = await archiveMileagePhotos(sql, await mileageStores());
    if (result.archived || result.failed || result.remaining) console.log('Mileage photo archive', JSON.stringify(result));
  } catch (error) { console.error('Mileage photo archive failed', error); }
  return new Response(null, { status: 204 });
}
export const config = { schedule: '30 10 * * *' };
