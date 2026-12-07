// Short in-memory caches that keep repeat database reads off a warm function instance
// (each avoided query is database compute and bandwidth on Netlify Database).
// Caches are per instance and only ever hold "yes, allowed" answers, so a block or revoke
// is never delayed by more than AUTH_CACHE_SECONDS on another instance, and an unblock or
// re-enable is never delayed at all. Same-instance changes clear the cache immediately.

export function authCacheMs(env = process.env) {
  const s = Number(env.AUTH_CACHE_SECONDS ?? 30);
  return Math.max(0, Math.min(120, Number.isFinite(s) ? s : 30)) * 1000;
}
const okAt = new Map();
export function cachedOk(key, now = Date.now()) {
  const at = okAt.get(key);
  return at !== undefined && now - at < authCacheMs();
}
export function rememberOk(key, now = Date.now()) {
  if (!authCacheMs()) return;
  if (okAt.size > 500) okAt.clear();
  okAt.set(key, now);
}
export function clearAuthCache() { okAt.clear(); }

// Debounce for "last seen" style writes: true at most once per `everyMs` per key.
const seenAt = new Map();
export function dueOnce(key, everyMs, now = Date.now()) {
  const at = seenAt.get(key);
  if (at !== undefined && now - at < everyMs) return false;
  if (seenAt.size > 500) seenAt.clear();
  seenAt.set(key, now);
  return true;
}
export function resetDebounce() { seenAt.clear(); }
