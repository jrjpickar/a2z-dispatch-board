// Stateless driver sign-in tokens. No session table: the token itself carries
// the driver's identity and an expiry, HMAC-signed so it cannot be forged or
// altered client-side. Read-only driver endpoints trust this instead of the
// same-origin CSRF check the dispatcher board uses (see lib/http.mjs).
import { createHmac, timingSafeEqual } from 'node:crypto';

function secret() {
  const value = process.env.DRIVER_TOKEN_SECRET;
  if (!value) throw new Error('DRIVER_TOKEN_SECRET is missing');
  return value;
}

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

export function signDriverToken(payload, ttlSeconds = 180 * 24 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  const body = encode({ ...payload, iat: now, exp: now + ttlSeconds });
  const signature = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${signature}`;
}

export function verifyDriverToken(token) {
  const [body, signature] = String(token || '').split('.');
  if (!body || !signature) return null;
  let expected;
  try { expected = createHmac('sha256', secret()).update(body).digest('base64url'); }
  catch { return null; }
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = decode(body); } catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload !== 'object' || !payload.driverKey || !payload.exp || payload.exp < now) return null;
  return payload;
}

export function driverIdentityFromRequest(request) {
  const header = request.headers.get('authorization') || '';
  const token = header.replace(/^Bearer /i, '').trim();
  return token ? verifyDriverToken(token) : null;
}

export const normalizePhone = value => String(value || '').replace(/\D/g, '').slice(-10);

export function driverKeyFor({ phone, name }) {
  const digits = normalizePhone(phone);
  if (digits) return `phone:${digits}`;
  return `name:${String(name || '').trim().toLowerCase()}`;
}

// A move only records a plain driverName/driverPhone (see mutateMove's
// assign_driver action) -- match on either, phone first since it's unique.
export function matchesDriver(move, identity) {
  if (!identity || !move) return false;
  const movePhone = normalizePhone(move.driverPhone);
  if (movePhone && identity.phone && movePhone === normalizePhone(identity.phone)) return true;
  const moveName = String(move.driverName || '').trim().toLowerCase();
  return !!moveName && moveName === String(identity.name || '').trim().toLowerCase();
}

// Same identity, but against a labor job's crew list (see normalizeCrew in
// lib/state.mjs -- each crew member is { id, name, phone }).
export function matchesWorker(job, identity) {
  if (!identity || !job) return false;
  const crew = Array.isArray(job.crew) ? job.crew : [];
  return crew.some(w => isSameIdentity(w, identity));
}

export function isSameIdentity(person, identity) {
  if (!person || !identity) return false;
  const personPhone = normalizePhone(person.phone);
  if (personPhone && identity.phone && personPhone === normalizePhone(identity.phone)) return true;
  const personName = String(person.name || '').trim().toLowerCase();
  return !!personName && personName === String(identity.name || '').trim().toLowerCase();
}

// ---------- One person, one identity ----------
// A person can reach the field app two ways: signed in by phone (key phone:5550001234) or
// by name when no phone was on file (key name:ana lopez). Dispatch can also add a phone to
// someone who was name only (manual-workers moves the sign in key), but a token already on
// their phone keeps the old key for months. Shifts saved under either key belong to the
// same person, so the clock looks them all up through this.
//   keys       every key this person's shifts may be saved under
//   canonical  the key new shifts use: the phone key if a phone is known, else the name key
// A name only sign in links to a phone only when exactly one enabled worker has that name,
// so two people who share a name are never merged.
export async function identityKeys(sql, identity) {
  const own = String(identity?.driverKey || '');
  const name = String(identity?.name || '').trim().toLowerCase();
  let phone = normalizePhone(identity?.phone);
  if (!phone && own.startsWith('phone:')) phone = normalizePhone(own);
  if (!phone && name) {
    const rows = await sql`select phone from dispatch_driver_codes where lower(btrim(name)) = ${name} and right(regexp_replace(phone, '\\D', '', 'g'), 10) <> ''`;
    const phones = [...new Set(rows.map(r => normalizePhone(r.phone)).filter(Boolean))];
    if (phones.length === 1) phone = phones[0];
  }
  const keys = new Set([own].filter(Boolean));
  if (phone) keys.add(`phone:${phone}`);
  if (name) keys.add(`name:${name}`);
  const canonical = phone ? `phone:${phone}` : own;
  return { keys: [...keys], canonical, phone };
}
