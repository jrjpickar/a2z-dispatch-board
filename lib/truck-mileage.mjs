// Truck mileage photos: a driver must send one to clock in on a route.
//
// Files live in Netlify Blobs: store "truck-mileage" while recent, then store
// "truck-mileage-archive" once they are ARCHIVE_DAYS old (truck-mileage-archive.mjs,
// daily). Nothing is ever deleted: the board opens recent and archived photos the same way.
// One row per photo in truck_mileage_photos, keyed by the shift the clock in will create
// (shift-<requestId>), so a retry can never attach a photo to the wrong shift.
import { StateError } from './state.mjs';
import { isDriverRouteShift } from './driver-worksheet.mjs';

export const ARCHIVE_DAYS = 10;
export const MAX_PHOTO_BYTES = 3.5 * 1024 * 1024;
const FRESH_MS = 2 * 3600000; // a photo older than this no longer shows the mileage at clock in
const PAGE = 48;

let storesPromise;
export const mileageStores = () => storesPromise ||= import('@netlify/blobs').then(({ getStore }) => ({
  active: getStore({ name: 'truck-mileage', consistency: 'strong' }),
  archive: getStore({ name: 'truck-mileage-archive', consistency: 'strong' })
})).catch(error => { storesPromise = undefined; throw error; });

function imageType(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new StateError('Take a photo of the mileage (JPG, PNG or WEBP).', 415);
}

export async function saveMileagePhoto(sql, stores, { requestId, jobId, bytes, keys, workerKey, workerName }) {
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId || '')) throw new StateError('A unique requestId is required', 428);
  if (!isDriverRouteShift(jobId) || jobId.length > 200) throw new StateError('Pick the route to clock in to.');
  if (!bytes.length) throw new StateError('Take a photo of the mileage.');
  if (bytes.length > MAX_PHOTO_BYTES) throw new StateError('The photo is over 3.5 MB.', 413);
  const mimeType = imageType(bytes);
  const shiftId = `shift-${requestId}`;
  const [[photo], [shift]] = await Promise.all([
    sql`select worker_key from truck_mileage_photos where shift_id = ${shiftId}`,
    sql`select worker_key from field_shifts where id = ${shiftId}`
  ]);
  if ([photo, shift].some(row => row && !keys.includes(row.worker_key))) throw new StateError('Request ID already used.', 409);
  if (photo && shift) return { ok: true, replayed: true }; // already clocked in with it: that photo is the record
  await stores.active.set(shiftId, new Blob([bytes], { type: mimeType }), { metadata: { mimeType } });
  await sql`insert into truck_mileage_photos (shift_id, worker_key, worker_name, job_id, mime_type, size_bytes)
    values (${shiftId}, ${workerKey}, ${workerName || ''}, ${jobId}, ${mimeType}, ${bytes.length})
    on conflict (shift_id) do update set job_id = excluded.job_id, mime_type = excluded.mime_type, size_bytes = excluded.size_bytes, uploaded_at = now(), archived_at = null`;
  return { ok: true };
}

// Clock in on a route calls this before it saves the shift.
export async function requireMileagePhoto(sql, { shiftId, jobId, keys }) {
  const [row] = await sql`select uploaded_at from truck_mileage_photos where shift_id = ${shiftId} and job_id = ${jobId} and worker_key = any(${keys})`;
  if (row && Date.now() - new Date(row.uploaded_at).getTime() < FRESH_MS) return;
  throw Object.assign(new StateError("Take a new photo of the truck's mileage to clock in. No photo button? Close the app and open it again.", 422), { code: 'mileage_photo_required' });
}

export async function readMileagePhoto(sql, stores, shiftId) {
  const [row] = await sql`select mime_type, archived_at from truck_mileage_photos where shift_id = ${shiftId}`;
  if (!row) throw new StateError('Mileage photo not found.', 404);
  // The other store second: covers a photo opened while it is being moved.
  for (const store of row.archived_at ? [stores.archive, stores.active] : [stores.active, stores.archive]) {
    const data = await store.get(shiftId, { type: 'arrayBuffer' });
    if (data) return { data, mimeType: row.mime_type };
  }
  throw new StateError('Mileage photo not found.', 404);
}

export async function listMileagePhotos(sql, { archived = false, search = '', day = '', offset = 0 } = {}) {
  const q = String(search).trim().toLowerCase().slice(0, 100);
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new StateError('day must be YYYY-MM-DD');
  const from = Number.isInteger(offset) && offset > 0 ? Math.min(offset, 1000000) : 0;
  const rows = await sql`select p.shift_id, p.worker_name, p.uploaded_at, p.archived_at, s.id is not null as clocked_in,
      coalesce(s.job_address, '') as job_address, coalesce(s.client_name, '') as client_name
    from truck_mileage_photos p left join field_shifts s on s.id = p.shift_id
    where (p.archived_at is not null) = ${archived}::boolean
      and (${q}::text = '' or strpos(lower(concat_ws(' ', p.worker_name, s.job_address, s.client_name)), ${q}::text) > 0)
      and (${day}::text = '' or to_char(p.uploaded_at at time zone 'America/Los_Angeles', 'YYYY-MM-DD') = ${day}::text)
    order by p.uploaded_at desc, p.shift_id limit ${PAGE + 1}::int offset ${from}::int`;
  return {
    photos: rows.slice(0, PAGE).map(r => ({ id: r.shift_id, driverName: r.worker_name, at: new Date(r.uploaded_at).toISOString(),
      archived: !!r.archived_at, clockedIn: r.clocked_in, jobAddress: r.job_address, clientName: r.client_name })),
    next: rows.length > PAGE ? from + PAGE : null
  };
}

// Moves photos past ARCHIVE_DAYS to the archive store. Safe to repeat or stop at any point:
// the active copy is removed only after the archive copy is confirmed and the row says so.
export async function archiveMileagePhotos(sql, stores, { deadlineMs = 20000 } = {}) {
  const started = Date.now(), result = { archived: 0, failed: 0 };
  const due = await sql`select shift_id, mime_type from truck_mileage_photos
    where archived_at is null and uploaded_at < now() - make_interval(days => ${ARCHIVE_DAYS}::int) order by uploaded_at limit 500`;
  const move = async ({ shift_id: id, mime_type: mimeType }) => {
    try {
      const data = await stores.active.get(id, { type: 'arrayBuffer' });
      if (data) await stores.archive.set(id, new Blob([data], { type: mimeType }), { metadata: { mimeType } });
      if (!await stores.archive.getMetadata(id)) throw new Error('photo file is missing');
      await sql`update truck_mileage_photos set archived_at = now() where shift_id = ${id}`;
      await stores.active.delete(id);
      result.archived++;
    } catch (error) { result.failed++; console.error('Mileage photo archive failed', id, error?.message); }
  };
  for (let i = 0; i < due.length && Date.now() - started < deadlineMs; i += 5) await Promise.all(due.slice(i, i + 5).map(move));
  return { ...result, remaining: due.length - result.archived - result.failed };
}
