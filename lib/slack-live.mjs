// Slack conversation lookup + thread replies (server side only).
// Nothing here runs in the browser and no secret leaves this module.
//
// Credentials (Netlify env, never sent to the browser):
//   SLACK_USER_TOKEN       xoxp user token. Used for search and for reading threads (search.messages needs a user token).
//   SLACK_BOT_TOKEN        optional xoxb token. If set, replies post as the bot, and it is the fallback reader for threads in
//                          private channels the bot was invited to (discovery by search still needs the user token's visibility); otherwise they post with SLACK_USER_TOKEN
//                          and so appear under that token owner's Slack name. Either way the text is stamped
//                          "<Dispatch user> replied via Dispatch".
//   SLACK_ALLOWED_CHANNELS OPTIONAL (narrows access; unset = whatever the tokens can read, never DMs). Comma-separated channel IDs (C…/G…) to restrict Dispatch to. Without it
//                          Dispatch can use any channel the Slack token(s) can read (the bot's channels, per its scopes).
//   SLACK_TEAM_ID          optional; if set the token's workspace (auth.test) must match.
//   SLACK_REPLIES_LIMIT    optional page size for thread reads (default 50, max 200; Slack may clamp it, e.g. to 15 for newer
//                          non-Marketplace apps, and the pager follows whatever Slack returns).
// Scopes assumed (verify against current Slack docs before launch): user: search:read, channels:history, groups:history,
// channels:read, groups:read, users:read; replying: chat:write on whichever token posts.
import { StateError } from './state.mjs';

export class SlackError extends Error {
  constructor(message, code, extra = {}) { super(message); this.name = 'SlackError'; this.code = code; Object.assign(this, extra); }
}

const API = 'https://slack.com/api/';
const MAX_TERMS = 6, MAX_TERM_LEN = 120, MAX_REPLY = 3000, SEARCH_CALL_BUDGET = 5, RESOLVE_BUDGET = 8, SEARCH_PAGE = 20, TIME_BUDGET_MS = 7000;
const TERM_KINDS = new Set(['id', 'shortid', 'address', 'project', 'alias', 'client']);
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/;
const TS = /^\d{1,12}\.\d{1,9}$/;

export function slackConfig(env = process.env) {
  const userToken = String(env.SLACK_USER_TOKEN || '').trim();
  const botToken = String(env.SLACK_BOT_TOKEN || '').trim();
  const allowed = new Set(String(env.SLACK_ALLOWED_CHANNELS || '').split(',').map(s => s.trim()).filter(s => CHANNEL_ID.test(s)));
  const lim = Number(env.SLACK_REPLIES_LIMIT || 50);
  const config = { userToken, botToken, allowed, teamId: String(env.SLACK_TEAM_ID || '').trim(), repliesLimit: Math.max(1, Math.min(200, Number.isFinite(lim) ? lim : 50)) };
  config.reason = !userToken ? 'SLACK_USER_TOKEN is not set.'
    : /^xox[bae]-/.test(userToken) ? 'SLACK_USER_TOKEN holds a bot/app token (xoxb-…). Slack bots cannot search. Put the user token (xoxp-…) in SLACK_USER_TOKEN and the bot token in SLACK_BOT_TOKEN.'
    : /^(xapp|xoxe)/.test(botToken) ? 'SLACK_BOT_TOKEN holds an app-level/config token (xapp-/xoxe-). Use the bot token (xoxb-…) from OAuth & Permissions > Bot User OAuth Token.' : '';
  config.enabled = !config.reason;
  return config;
}

// Slack mrkdwn control characters: escaping & < > stops <!channel>, <@U123> and link tricks from being interpreted.
export const slackEscape = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function stampedText(userName, text) {
  const name = slackEscape(String(userName || 'A dispatcher').replace(/[\r\n*_`~]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)) || 'A dispatcher';
  return `*${name}* replied via Dispatch:\n${slackEscape(text)}`;
}

/** Thin Slack Web API caller. fetchImpl is injected (tests pass a fake). Only https://slack.com/api/ is ever called. */
export function createSlackCaller(fetchImpl) {
  return async function call(token, method, params = {}, { post = false, form = false, signal } = {}) {
    if (!token) throw new SlackError('Slack is not connected.', 'not_configured');
    const url = new URL(API + method);
    const init = { method: post || form ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` }, signal };
    if (form) init.body = new URLSearchParams(params); // files.getUploadURLExternal takes form fields only
    else if (post) { init.headers['Content-Type'] = 'application/json; charset=utf-8'; init.body = JSON.stringify(params); }
    else for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, String(v));
    let res;
    try { res = await fetchImpl(url.href, init); } catch (e) { if (e?.name === 'AbortError') throw e; throw new SlackError('Slack could not be reached.', 'unavailable'); }
    if (res.status === 429) throw new SlackError('Slack is rate limiting requests.', 'ratelimited', { retryAfterSec: Math.max(1, Math.min(300, Number(res.headers.get('retry-after')) || 30)) });
    let body; try { body = await res.json(); } catch { throw new SlackError('Slack returned an unreadable answer.', 'server_error'); }
    if (body.ok) return body;
    const e = String(body.error || 'unknown');
    if (e === 'ratelimited' || e === 'rate_limited') throw new SlackError('Slack is rate limiting requests.', 'ratelimited', { retryAfterSec: Math.max(1, Math.min(300, Number(res.headers.get('retry-after')) || 30)) });
    if (['token_revoked', 'token_expired', 'invalid_auth', 'not_authed', 'account_inactive'].includes(e)) throw new SlackError('Slack access expired or was revoked.', 'token_expired');
    if (e === 'missing_scope') throw new SlackError('The Slack token is missing a required permission.', 'missing_scope');
    if (['channel_not_found', 'thread_not_found', 'not_in_channel', 'channel_is_limited_access'].includes(e)) throw new SlackError('That Slack conversation is not available.', 'thread_not_found');
    if (e === 'is_archived') throw new SlackError('That Slack channel is archived.', 'cannot_reply');
    if (['restricted_action_thread_locked', 'restricted_action_read_only_channel', 'cannot_reply_to_message', 'restricted_action'].includes(e)) throw new SlackError('Slack does not allow replies to that thread.', 'cannot_reply');
    if (['no_permission', 'access_denied', 'not_allowed_token_type', 'ekm_access_denied', 'team_access_not_granted', 'org_login_required'].includes(e)) throw new SlackError(`Slack refused this token for ${method} (${e}). Check that token's type and scopes, and that the app is installed to the workspace.`, 'missing_scope', { slackError: e, slackMethod: method });
    if (['msg_too_long', 'no_text', 'invalid_blocks'].includes(e)) throw new SlackError(`Slack rejected the message (${e}).`, 'cannot_reply', { slackError: e });
    throw new SlackError(`Slack refused the request (${e}).`, 'server_error', { slackError: e });
  };
}

export function validateTerms(input) {
  if (!Array.isArray(input) || !input.length) throw new StateError('Search terms are required.');
  const out = [];
  for (const t of input.slice(0, MAX_TERMS)) {
    const kind = String(t?.kind || ''), value = String(t?.value || '').replace(/[\u0000-\u001f]/g, ' ').trim();
    if (!TERM_KINDS.has(kind) || !value) continue;
    if (value.length > MAX_TERM_LEN) throw new StateError(`A search term is longer than ${MAX_TERM_LEN} characters.`);
    out.push({ kind, value });
  }
  if (!out.length) throw new StateError('Search terms are required.');
  return out;
}
const searchQuery = t => '"' + t.value.replace(/"/g, ' ').replace(/\s+/g, ' ').trim() + '"';
const tsFromPermalink = p => { try { const v = new URL(p).searchParams.get('thread_ts'); return v && TS.test(v) ? v : ''; } catch { return ''; } };

export function createSlackLookup({ config = slackConfig(), fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const call = createSlackCaller(fetchImpl);
  const names = new Map(); // slack user id -> display name (per instance, bounded)
  const sent = new Map(); // requestId -> { at, result }
  let ws = null;

  const need = () => { if (!config.enabled) throw new SlackError(config.reason || 'Slack lookup is not configured.', 'not_configured'); };
  async function workspace(signal) {
    if (ws) return ws;
    const r = await call(config.userToken, 'auth.test', {}, { post: true, signal });
    if (config.teamId && r.team_id !== config.teamId) throw new SlackError('The Slack token belongs to a different workspace than SLACK_TEAM_ID.', 'not_configured');
    return (ws = { id: String(r.team_id || ''), name: String(r.team || 'Slack') });
  }
  // Optional SLACK_ALLOWED_CHANNELS narrows access. Without it, what the Slack tokens can read decides, but DMs and group DMs are never shown.
  const allowedChannel = id => config.allowed.size ? config.allowed.has(String(id)) : CHANNEL_ID.test(String(id));
  const dmCache = new Map();
  async function isDirectMessage(id, signal) {
    if (config.allowed.size) return false;
    if (dmCache.has(id)) return dmCache.get(id);
    let dm = true; // unknown = treat as private, fail closed
    try { const c = (await read('conversations.info', { channel: id }, signal)).channel || {}; dm = !!(c.is_im || c.is_mpim); } catch (e) { if (e.name === 'AbortError' || e.code === 'ratelimited' || e.code === 'token_expired') throw e; }
    dmCache.set(id, dm); return dm;
  }
  // Thread reads: the shared user token first; if it cannot see the channel (private, user not a member) and a bot token is set,
  // retry with the bot, which can read channels it was invited to (needs channels:history / groups:history on the bot).
  async function read(method, params, signal) {
    try { return await call(config.userToken, method, params, { signal }); }
    catch (e) { if (config.botToken && e.code === 'thread_not_found') return call(config.botToken, method, params, { signal }); throw e; }
  }
  async function userName(id, signal) {
    if (!id) return 'Unknown';
    if (names.has(id)) return names.get(id);
    let name = String(id);
    try { const r = await call(config.userToken, 'users.info', { user: id }, { signal }); name = r.user?.profile?.display_name || r.user?.real_name || r.user?.name || name; }
    catch (e) { if (e.name === 'AbortError' || e.code === 'ratelimited' || e.code === 'token_expired') throw e; }
    if (names.size > 500) names.clear();
    names.set(id, name);
    return name;
  }
  async function normMsg(m, signal, fallbackName) {
    const deleted = m.subtype === 'tombstone' || m.subtype === 'message_deleted';
    return { ts: String(m.ts), user: fallbackName || (m.bot_profile?.name) || await userName(m.user, signal), text: deleted ? '' : String(m.text || ''), ...(m.edited ? { edited: true } : {}), ...(deleted ? { deleted: true } : {}) };
  }
  const channelNameCache = new Map();
  async function channelName(id, hint, signal) {
    if (hint) { channelNameCache.set(id, hint); return hint; }
    if (channelNameCache.has(id)) return channelNameCache.get(id);
    let n = id;
    try { n = (await read('conversations.info', { channel: id }, signal)).channel?.name || id; } catch (e) { if (e.name === 'AbortError' || e.code === 'ratelimited' || e.code === 'token_expired') throw e; }
    channelNameCache.set(id, n); return n;
  }

  return {
    config,
    /** Safe summary for the browser. Never includes tokens or the channel list. */
    status() {
      return { enabled: config.enabled, reason: config.enabled ? '' : config.reason, canReply: config.enabled, postsAs: config.botToken ? 'bot' : 'token_owner' };
    },

    /** One bounded step of the search. cursor "t:p" = term index : page. */
    async search({ terms, cursor, signal }) {
      need();
      terms = validateTerms(terms);
      const team = await workspace(signal);
      let [ti, page] = /^\d{1,2}:\d{1,3}$/.test(String(cursor || '')) ? String(cursor).split(':').map(Number) : [0, 1];
      const hits = new Map(), restrictedKeys = new Set();
      let calls = 0, resolveLeft = RESOLVE_BUDGET, next = null, unresolved = 0, skipped = 0, firstErr = null, okCalls = 0;
      const deadline = now() + TIME_BUDGET_MS; // stay inside the host's function time limit; the rest continues via the cursor
      while (ti < terms.length && calls < SEARCH_CALL_BUDGET && (calls === 0 || now() < deadline)) {
        calls++;
        let r;
        try { r = await call(config.userToken, 'search.messages', { query: searchQuery(terms[ti]), count: SEARCH_PAGE, page, sort: 'timestamp', sort_dir: 'desc' }, { signal }); okCalls++; }
        catch (e) {
          // One term Slack refuses must not sink the others; access, limit and network problems still stop the search.
          if (!(e instanceof SlackError) || e.code !== 'server_error') throw e;
          firstErr ||= e; skipped++; ti++; page = 1; next = ti < terms.length ? `${ti}:1` : null; continue;
        }
        const matches = r.messages?.matches || [];
        for (const m of matches) {
          const cid = String(m.channel?.id || '');
          if (!allowedChannel(cid) || m.channel?.is_im || m.channel?.is_mpim) { restrictedKeys.add(cid); continue; } // not enabled for Dispatch: counted, never shown
          if (!TS.test(String(m.ts || ''))) continue;
          const parentTs = tsFromPermalink(m.permalink);
          const key = `${cid}:${m.ts}`;
          if (!hits.has(key)) hits.set(key, { cid, m, parentTs, cname: m.channel?.name });
        }
        const pages = Number(r.messages?.paging?.pages || r.messages?.pagination?.page_count || 1);
        if (page < pages && page < 5) page++; else { ti++; page = 1; }
        if (ti < terms.length) next = `${ti}:${page}`; else next = null;
      }
      if (ti >= terms.length) next = null;
      if (!okCalls && firstErr) throw firstErr;
      const threads = [];
      for (const { cid, m, parentTs, cname } of hits.values()) {
        const isReply = parentTs && parentTs !== m.ts;
        const rootTs = isReply ? parentTs : m.ts;
        let root, replyCount = 0, hitReplies = [];
        if (now() > deadline) resolveLeft = 0;
        if (!isReply) {
          // Top-level post: the hit is the root. Reply count comes from the thread read (cheap, limit 1) while budget lasts.
          root = await normMsg({ ts: m.ts, user: m.user, text: m.text, username: m.username }, signal, m.username && !m.user ? m.username : undefined);
          if (resolveLeft > 0) { resolveLeft--; try { const t = await call(config.userToken, 'conversations.replies', { channel: cid, ts: m.ts, limit: 1 }, { signal }); replyCount = Number(t.messages?.[0]?.reply_count || 0); } catch (e) { if (e.name === 'AbortError' || e.code === 'ratelimited' || e.code === 'token_expired') throw e; unresolved++; } }
          else unresolved++;
        } else {
          // Reply-only hit: resolve to the parent so the result is the conversation, not the fragment.
          if (resolveLeft <= 0) { unresolved++; continue; }
          resolveLeft--;
          try {
            const t = await call(config.userToken, 'conversations.replies', { channel: cid, ts: rootTs, limit: 1 }, { signal });
            const p = t.messages?.[0]; if (!p) { unresolved++; continue; }
            root = await normMsg(p, signal); replyCount = Number(p.reply_count || 0);
            hitReplies = [await normMsg({ ts: m.ts, user: m.user, text: m.text, username: m.username }, signal)];
          } catch (e) { if (e.name === 'AbortError' || e.code === 'ratelimited' || e.code === 'token_expired') throw e; unresolved++; continue; }
        }
        threads.push({ workspace: team.id, workspaceName: team.name, channelId: cid, channelName: await channelName(cid, cname, signal), root, replyCount, hitReplies, permalink: String(m.permalink || '') });
      }
      const notices = [];
      if (skipped) notices.push(`${skipped} search term${skipped === 1 ? ' was' : 's were'} refused by Slack and skipped.`);
      if (unresolved) notices.push(`${unresolved} possible match${unresolved === 1 ? ' was' : 'es were'} not opened because of Slack's request limits. Search again later.`);
      const restricted = restrictedKeys.size ? [{ name: `${restrictedKeys.size} conversation source${restrictedKeys.size === 1 ? '' : 's'} not enabled for Dispatch`, reason: 'not_allow_listed' }] : [];
      return { threads, nextCursor: next, complete: !next && !unresolved && !restricted.length, restricted, notices };
    },

    async loadThread({ channelId, ts, cursor, signal }) {
      need();
      if (!allowedChannel(channelId) || !TS.test(String(ts || '')) || await isDirectMessage(channelId, signal)) throw new SlackError('That Slack conversation is not available.', 'thread_not_found');
      if (cursor != null && !/^[\w=+/.-]{1,300}$/.test(String(cursor))) throw new StateError('Invalid cursor.');
      const r = await read('conversations.replies', { channel: channelId, ts, limit: config.repliesLimit, cursor }, signal);
      const msgs = r.messages || [];
      const first = !cursor;
      const rootRaw = first ? msgs[0] : null;
      if (first && (!rootRaw || String(rootRaw.ts) !== ts)) throw new SlackError('That Slack conversation is not available.', 'thread_not_found');
      const replies = [];
      for (const m of (first ? msgs.slice(1) : msgs.filter(x => String(x.ts) !== ts))) replies.push(await normMsg(m, signal));
      return { root: rootRaw ? await normMsg(rootRaw, signal) : null, replies, replyCount: Number(rootRaw?.reply_count ?? 0), nextCursor: r.response_metadata?.next_cursor || null };
    },

    /** Reply in an existing thread of an allow-listed channel. The name stamped on it is the signed-in user's, never client-supplied. */
    async postReply({ channelId, threadTs, text, userName: who, requestId, signal }) {
      need();
      if (!allowedChannel(channelId) || !TS.test(String(threadTs || '')) || await isDirectMessage(channelId, signal)) throw new SlackError('That Slack conversation is not available.', 'thread_not_found');
      const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
      if (!body) throw new StateError('Write a reply first.');
      if (body.length > MAX_REPLY) throw new StateError(`Replies can be up to ${MAX_REPLY} characters.`);
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(String(requestId || ''))) throw new StateError('A unique requestId is required', 428);
      const prior = sent.get(requestId);
      if (prior) return { ...prior.result, replayed: true };
      // The thread must exist and be a thread root this token can read (Slack asks for the parent ts, not a reply's).
      const check = await read('conversations.replies', { channel: channelId, ts: threadTs, limit: 1 }, signal);
      if (!check.messages?.[0] || String(check.messages[0].ts) !== threadTs) throw new SlackError('That Slack conversation is not available.', 'thread_not_found');
      const token = config.botToken || config.userToken;
      const r = await call(token, 'chat.postMessage', { channel: channelId, thread_ts: threadTs, text: stampedText(who, body), parse: 'none', link_names: false, unfurl_links: false, unfurl_media: false, reply_broadcast: false }, { post: true, signal }).catch(e => { if (e instanceof SlackError && e.code === 'thread_not_found') throw new SlackError(config.botToken ? 'The Slack bot cannot post there. Invite the bot to that channel, then retry.' : 'Slack would not accept the reply in that channel.', 'cannot_reply', { slackError: e.slackError }); throw e; });
      const result = { ok: true, message: { ts: String(r.ts || r.message?.ts || ''), user: `${String(who || 'A dispatcher').slice(0, 60)} via Dispatch`, text: stampedText(who, body).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), viaDispatch: true } };
      if (sent.size > 300) sent.clear();
      sent.set(requestId, { at: now(), result });
      return result;
    },
  };
}
