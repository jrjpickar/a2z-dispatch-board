// Truck mileage photos (lib/truck-mileage.mjs).
//   POST /api/truck-mileage?requestId=...&jobId=driver-route:...   the photo as the request body
//        Field App (Authorization: Bearer). requestId is the one the clock in will use.
//   GET  /api/truck-mileage?photo=<shiftId>                        the photo (signed-in board user)
//   GET  /api/truck-mileage?view=recent|archived&q=&day=&offset=   the list (signed-in board user)
import { db, ensureSchema } from './db.mjs';
import { json, errorResponse } from '../../lib/http.mjs';
import { requireSession } from '../../lib/session.mjs';
import { StateError } from '../../lib/state.mjs';
import { driverIdentityFromRequest, identityKeys } from '../../lib/driver-token.mjs';
import { requireEnabledDriver } from '../../lib/driver-access.mjs';
import { canUseDriverWorksheet } from '../../lib/driver-worksheet.mjs';
import { MAX_PHOTO_BYTES, listMileagePhotos, mileageStores, readMileagePhoto, saveMileagePhoto } from '../../lib/truck-mileage.mjs';

export default async function handler(request) {
  try {
    const params = new URL(request.url).searchParams;
    if (request.method === 'GET') {
      await requireSession(request);
      const sql = db(); await ensureSchema(sql);
      const id = params.get('photo');
      if (id === null) return json(await listMileagePhotos(sql, { archived: params.get('view') === 'archived', search: params.get('q') || '', day: params.get('day') || '', offset: Number(params.get('offset')) }));
      const { data, mimeType } = await readMileagePhoto(sql, await mileageStores(), id.slice(0, 200));
      return new Response(data, { headers: { 'content-type': mimeType, 'cache-control': 'private, max-age=3600', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff' } });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' });
    const identity = driverIdentityFromRequest(request);
    if (!identity) throw new StateError('Sign in again', 401);
    const sql = db(); await ensureSchema(sql);
    await requireEnabledDriver(sql, identity);
    if (!await canUseDriverWorksheet(sql, identity)) throw new StateError('Only drivers can send a mileage photo.', 403);
    if (Number(request.headers.get('content-length')) > MAX_PHOTO_BYTES) throw new StateError('The photo is over 3.5 MB.', 413);
    const [{ keys, canonical }, body, stores] = await Promise.all([identityKeys(sql, identity), request.arrayBuffer(), mileageStores()]);
    return json(await saveMileagePhoto(sql, stores, { requestId: params.get('requestId'), jobId: params.get('jobId'), bytes: Buffer.from(body), keys, workerKey: canonical, workerName: identity.name }));
  } catch (error) { return errorResponse(error); }
}
