// Field App access list (dispatch_driver_codes): who may use the app, and revoking.
// A sign in token (lib/driver-token.mjs) lasts months and carries no list check of its own,
// so every field app endpoint calls requireEnabledDriver: a revoked worker is refused on the
// next request, not when the token expires.
import { StateError } from './state.mjs';
import { identityKeys, normalizePhone, driverKeyFor } from './driver-token.mjs';
import { cachedOk, rememberOk, clearAuthCache } from './ttl-cache.mjs';

export const ACCESS_REMOVED = 'Your Field App access was removed. Check with dispatch.';

// Is this signed-in worker still on the enabled list? Matches by any key of the same person
// (phone key, name key) or by phone number, so a worker dispatch re-keyed (added a phone to a
// name only worker, or the other way round) is not locked out.
export async function driverEnabled(sql, identity) {
  const { keys, phone } = await identityKeys(sql, identity);
  const [row] = await sql`select 1 as ok from dispatch_driver_codes
    where driver_key = any(${keys}) or (${phone} <> '' and right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${phone}) limit 1`;
  return !!row;
}
export async function requireEnabledDriver(sql, identity) {
  const key = identity?.driverKey ? 'drv:' + identity.driverKey : '';
  if (key && cachedOk(key)) return; // enabled a moment ago; only "enabled" is remembered (lib/ttl-cache.mjs)
  if (!(await driverEnabled(sql, identity))) throw new StateError(ACCESS_REMOVED, 401);
  if (key) rememberOk(key);
}

// Removes Field App access for one person, however the row is keyed. The board sends the
// name and phone it has on its roster, which can differ from how access was first enabled
// (enabled by name before a phone was on file, or the other way round), so matching only the
// key built from the roster could silently remove nothing. Rows are removed when:
//   - the key matches, or the phone number matches, or
//   - the name matches and the row has no phone (a name only sign in), or the request has no
//     phone and exactly one enabled worker has that name.
// Returns the removed rows.
export async function revokeDriverAccess(sql, { name = '', phone = '' } = {}) {
  const phone10 = normalizePhone(phone);
  const nm = String(name || '').trim().toLowerCase();
  const key = nm || phone10 ? driverKeyFor({ phone, name }) : '';
  const rows = await sql`select driver_key, name, phone from dispatch_driver_codes`;
  const named = rows.filter(r => nm && String(r.name || '').trim().toLowerCase() === nm);
  const doomed = new Set();
  for (const r of rows) {
    if (key && r.driver_key === key) doomed.add(r.driver_key);
    if (phone10 && normalizePhone(r.phone) === phone10) doomed.add(r.driver_key);
  }
  for (const r of named) {
    if (!normalizePhone(r.phone)) doomed.add(r.driver_key);
    else if (!phone10 && named.length === 1) doomed.add(r.driver_key);
  }
  if (!doomed.size) return [];
  clearAuthCache(); // a revoke takes effect on this instance at once
  return sql`delete from dispatch_driver_codes where driver_key = any(${[...doomed]}) returning driver_key, name, phone`;
}
// Every key a removed row's shifts may be saved under.
export const shiftKeysOf = rows => [...new Set(rows.flatMap(r => [r.driver_key, normalizePhone(r.phone) ? `phone:${normalizePhone(r.phone)}` : '', String(r.name || '').trim() ? `name:${String(r.name).trim().toLowerCase()}` : '']).filter(Boolean))];
