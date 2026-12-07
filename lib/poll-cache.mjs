// Poll short-circuit for /api/shared-state and /api/logistics-state (?since=).
// Each board tab polls every 30-60 s, and with several tabs open the same "anything new?"
// question hit the database again and again. After a poll that found nothing newer than
// `since` (or only rows up to `max`), a follow-up poll within POLL_CACHE_SECONDS whose own
// `since` is already at or past `max` is answered from memory with no database query.
// The reply keeps the cached serverTime, so the client's next `since` is not moved forward
// and a write that lands inside the window is picked up by the following poll.
// Writes through saveState() clear the entry on this instance at once.
export function pollCacheMs(env = process.env) {
  const s = Number(env.POLL_CACHE_SECONDS ?? 5);
  return Math.max(0, Math.min(30, Number.isFinite(s) ? s : 5)) * 1000;
}
const entries = new Map();
export function peekPoll(name, since, now = Date.now()) {
  const ttl = pollCacheMs();
  const e = entries.get(name);
  if (!ttl || !e || !since || now - e.at >= ttl) return null;
  return since.getTime() >= e.max ? e : null;
}
// max: ms timestamp; nothing in the table was updated after it when this was read.
export function rememberPoll(name, { max, serverTime, extra }, now = Date.now()) {
  if (!pollCacheMs() || !Number.isFinite(max)) return;
  entries.set(name, { at: now, max, serverTime, extra });
}
export function invalidatePollCache(name) { if (name) entries.delete(name); else entries.clear(); }
