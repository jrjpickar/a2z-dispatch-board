// HTTP layer for /api/slack-lookup. Pure of globals: auth and the Slack adapter are injected so tests need no network or database.
//   GET  ?status=1                       -> { enabled, canReply, postsAs, viewerName }   (never secrets or channel IDs)
//   POST { op:'search',  jobId, terms, cursor }
//   POST { op:'thread',  jobId, channelId, ts, cursor }
//   POST { op:'reply',   jobId, channelId, threadTs, text, requestId }
// Every POST needs a same-origin signed-in non-viewer session (authorizeWrite). The signed-in name stamps replies.
import { StateError } from './state.mjs';
import { SlackError } from './slack-live.mjs';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const HTTP = { not_configured: 503, token_expired: 424, ratelimited: 429, thread_not_found: 404, cannot_reply: 409, missing_scope: 424, unavailable: 502, server_error: 502 };

export async function routeSlack(request, { lookup, authorizeRead, authorizeWrite, sessionFromRequest, isViewerOrBlocked, isAdminProfile = async () => false, audit = () => {} }) {
  try {
    if (request.method === 'GET') {
      await authorizeRead(request);
      const session = sessionFromRequest(request);
      if (!session) throw new StateError('Sign in to the dashboard first (reload the page).', 401);
      if (await isViewerOrBlocked(session)) return json({ enabled: false, reason: 'Not available for your profile.' });
      const st = lookup.status();
      // Admins see WHY it is off (missing env var names only, never values) so a silent deploy problem is findable.
      return json({ ...st, viewerName: session.name || '', ...(!st.enabled && await isAdminProfile(session) ? { setupHint: true } : {}) });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    await authorizeWrite(request);
    const session = sessionFromRequest(request);
    if (!session) throw new StateError('Sign in to the dashboard first (reload the page).', 401);
    if (!(request.headers.get('content-type') || '').toLowerCase().includes('application/json')) throw new StateError('Content-Type must be application/json', 415);
    const text = await request.text();
    if (text.length > 16 * 1024) throw new StateError('Payload too large', 413);
    let b; try { b = JSON.parse(text); } catch { throw new StateError('Request body must be valid JSON'); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new StateError('JSON object required');
    const jobId = String(b.jobId || '').trim();
    if (!jobId || jobId.length > 160) throw new StateError('jobId is required');
    const signal = request.signal;
    if (b.op === 'search') {
      const out = await lookup.search({ terms: b.terms, cursor: b.cursor, signal });
      audit('search', session, jobId, {});
      return json(out);
    }
    if (b.op === 'thread') return json(await lookup.loadThread({ channelId: String(b.channelId || ''), ts: String(b.ts || ''), cursor: b.cursor, signal }));
    if (b.op === 'reply') {
      const out = await lookup.postReply({ channelId: String(b.channelId || ''), threadTs: String(b.threadTs || ''), text: b.text, userName: session.name, requestId: String(b.requestId || ''), signal });
      audit('reply', session, jobId, { channelId: String(b.channelId), threadTs: String(b.threadTs), chars: String(b.text || '').length, replayed: !!out.replayed });
      return json(out);
    }
    throw new StateError('Unknown operation.');
  } catch (e) {
    if (e instanceof StateError) return json({ error: e.message }, e.status || 400);
    if (e instanceof SlackError && e.slackError) console.error('Slack API refused', e.slackError); // Slack's own error code only, never tokens or message text
    if (e instanceof SlackError) return json({ error: e.message, code: e.code, ...(e.slackError ? { slackError: e.slackError } : {}), ...(e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}) }, HTTP[e.code] || 502, e.retryAfterSec ? { 'retry-after': String(e.retryAfterSec) } : {});
    if (e?.name === 'AbortError') return json({ error: 'Request cancelled.' }, 499);
    console.error('Slack lookup failed', e?.message || e); // never log tokens or message bodies
    return json({ error: 'Slack lookup failed.', code: 'server_error' }, 502);
  }
}
