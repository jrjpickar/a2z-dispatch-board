// Live Slack adapter + route, tested with a fake Slack. No network: the fake fetch is the only transport and refuses any host but slack.com.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { StateError } from '../lib/state.mjs';
import { slackConfig, createSlackLookup, stampedText, slackEscape, SlackError } from '../lib/slack-live.mjs';
import { routeSlack } from '../lib/slack-route.mjs';

const ENV = { SLACK_USER_TOKEN: 'xoxp-USER-SECRET', SLACK_ALLOWED_CHANNELS: 'C0ALLOW01,G0ALLOW02' };
const ROOT = '1700000000.000100', REPLY1 = '1700000100.000200', REPLY2 = '1700000200.000300';

function fakeSlack(over = {}) {
  const calls = [];
  const state = { errors: {}, ...over };
  const msgs = {
    G0PRIVATE: [{ ts: ROOT, user: 'U1', text: 'private job talk', reply_count: 1 }, { ts: REPLY1, user: 'U2', text: 'ok', thread_ts: ROOT }],
    C0ALLOW01: [{ ts: ROOT, user: 'U1', text: 'oppK3m9XqR2vLb7NdT4c booked', reply_count: 2 }, { ts: REPLY1, user: 'U2', text: 'on it', thread_ts: ROOT }, { ts: REPLY2, user: 'U1', text: 'done', thread_ts: ROOT, edited: { user: 'U1', ts: '1' } }],
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://slack.com', 'only slack.com may be called');
    assert.ok(u.pathname.startsWith('/api/'));
    const method = u.pathname.slice(5);
    const token = (init.headers?.Authorization || '').replace('Bearer ', '');
    const body = init.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams);
    calls.push({ method, token, body, post: init.method === 'POST' });
    const reply = (j, status = 200, headers = {}) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json', ...headers } });
    if (state.errors[method]) { const e = state.errors[method]; return e.status ? reply({ ok: false }, e.status, e.headers) : reply({ ok: false, error: e.error }); }
    switch (method) {
      case 'auth.test': return reply({ ok: true, team_id: 'T0TEAM', team: 'A2Z' });
      case 'users.info': return reply({ ok: true, user: { id: body.user, profile: { display_name: body.user === 'U1' ? 'Ava' : 'Ben' } } });
      case 'conversations.info': return reply({ ok: true, channel: { id: body.channel, name: 'bids' } });
      case 'search.messages': return reply({ ok: true, messages: { paging: { pages: 1 }, matches: state.matches || [
        { channel: { id: 'C0ALLOW01', name: 'bids' }, ts: ROOT, user: 'U1', text: 'oppK3m9XqR2vLb7NdT4c booked', permalink: 'https://a2z.slack.com/archives/C0ALLOW01/p1700000000000100' },
        { channel: { id: 'C0ALLOW01', name: 'bids' }, ts: REPLY1, user: 'U2', text: 'for 1420 N Maple Ridge Dr', permalink: `https://a2z.slack.com/archives/C0ALLOW01/p1700000100000200?thread_ts=${ROOT}&cid=C0ALLOW01` },
        { channel: { id: 'C0SECRET1', name: 'secret-exec' }, ts: ROOT, user: 'U9', text: 'oppK3m9XqR2vLb7NdT4c private', permalink: 'https://a2z.slack.com/archives/C0SECRET1/p1' },
      ] } });
      case 'conversations.replies': {
        if (state.botOnly?.includes(body.channel) && token.startsWith('xoxp')) return reply({ ok: false, error: 'channel_not_found' });
        const list = msgs[body.channel]; if (!list) return reply({ ok: false, error: 'channel_not_found' });
        const idx = list.findIndex(m => m.ts === body.ts); if (idx < 0) return reply({ ok: false, error: 'thread_not_found' });
        const thread = [list[0], ...list.slice(1)];
        const limit = Number(body.limit || 1000);
        if (body.cursor === 'PAGE2') return reply({ ok: true, messages: thread.slice(2), has_more: false });
        const page = thread.slice(0, Math.min(limit, thread.length > 2 && limit === 2 ? 2 : thread.length));
        return reply({ ok: true, messages: page, has_more: page.length < thread.length, response_metadata: page.length < thread.length ? { next_cursor: 'PAGE2' } : {} });
      }
      case 'chat.postMessage': return reply({ ok: true, ts: '1700000300.000400', message: { ts: '1700000300.000400' } });
      default: return reply({ ok: false, error: 'unknown_method' });
    }
  };
  return { fetchImpl, calls };
}
const lookup = (env = ENV, over) => { const f = fakeSlack(over); return { ...f, l: createSlackLookup({ config: slackConfig(env), fetchImpl: f.fetchImpl }) }; };
const terms = [{ kind: 'id', value: 'oppK3m9XqR2vLb7NdT4c' }, { kind: 'address', value: '1420 N. Maple Ridge Dr, Sacramento, CA' }];

test('no token means off and no Slack call', async () => {
  for (const env of [{ SLACK_ALLOWED_CHANNELS: 'C0ALLOW01' }, {}]) {
    const { l, calls } = lookup(env);
    assert.equal(l.status().enabled, false);
    assert.ok(l.status().reason);
    await assert.rejects(l.search({ terms }), { code: 'not_configured' });
    await assert.rejects(l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x', requestId: 'r'.repeat(20) }), { code: 'not_configured' });
    assert.equal(calls.length, 0);
  }
});

test('status never exposes tokens or channel ids', () => {
  const { l } = lookup({ ...ENV, SLACK_BOT_TOKEN: 'xoxb-BOT-SECRET' });
  const s = JSON.stringify(l.status());
  assert.doesNotMatch(s, /xox|C0ALLOW|G0ALLOW/);
  assert.equal(l.status().postsAs, 'bot');
  assert.equal(lookup().l.status().postsAs, 'token_owner');
});

test('search: allow-list is the boundary; reply-only hits resolve to the parent; only slack.com is called', async () => {
  const { l, calls } = lookup();
  const r = await l.search({ terms });
  assert.ok(calls.every(c => c.method !== 'chat.postMessage'));
  assert.ok(calls.every(c => c.token === 'xoxp-USER-SECRET'));
  assert.equal(JSON.stringify(r).includes('secret-exec') || JSON.stringify(r).includes('private'), false, 'non-allow-listed content never returned');
  assert.equal(r.restricted.length, 1); assert.match(r.restricted[0].name, /not enabled for Dispatch/);
  assert.equal(r.complete, false, 'restricted sources: never exhaustive');
  const reply = r.threads.find(t => t.hitReplies.length);
  assert.equal(reply.root.ts, ROOT, 'resolved to the parent');
  assert.equal(reply.root.text, 'oppK3m9XqR2vLb7NdT4c booked');
  assert.equal(reply.hitReplies[0].ts, REPLY1);
  assert.equal(reply.replyCount, 2);
  assert.equal(reply.workspace, 'T0TEAM'); assert.equal(typeof reply.root.ts, 'string');
  const top = r.threads.find(t => !t.hitReplies.length);
  assert.equal(top.replyCount, 2); assert.equal(top.channelName, 'bids');
});

test('search validates and bounds terms', async () => {
  const { l } = lookup();
  await assert.rejects(l.search({ terms: [] }), StateError);
  await assert.rejects(l.search({ terms: [{ kind: 'evil', value: 'x' }] }), StateError);
  await assert.rejects(l.search({ terms: [{ kind: 'alias', value: 'x'.repeat(500) }] }), StateError);
  const f = fakeSlack(); const l2 = createSlackLookup({ config: slackConfig(ENV), fetchImpl: f.fetchImpl });
  await l2.search({ terms: Array.from({ length: 20 }, (_, i) => ({ kind: 'alias', value: 'a' + i })) });
  assert.ok(f.calls.filter(c => c.method === 'search.messages').length <= 5, 'search calls per request are bounded');
});

test('search paginates across terms with a cursor and never claims completeness while more remain', async () => {
  const f = fakeSlack({ matches: [] }); const l = createSlackLookup({ config: slackConfig(ENV), fetchImpl: f.fetchImpl });
  const many = Array.from({ length: 6 }, (_, i) => ({ kind: 'alias', value: 'term' + i }));
  const a = await l.search({ terms: many });
  assert.ok(a.nextCursor); assert.equal(a.complete, false);
  const b = await l.search({ terms: many, cursor: a.nextCursor });
  assert.equal(b.nextCursor, null); assert.equal(b.complete, true);
});

test('loadThread: pages follow Slack cursors; refuses other channels and reply timestamps', async () => {
  const { l, calls } = lookup({ ...ENV, SLACK_REPLIES_LIMIT: '2' });
  const p1 = await l.loadThread({ channelId: 'C0ALLOW01', ts: ROOT });
  assert.equal(p1.root.ts, ROOT); assert.equal(p1.replies.length, 1); assert.equal(p1.nextCursor, 'PAGE2'); assert.equal(p1.replyCount, 2);
  const p2 = await l.loadThread({ channelId: 'C0ALLOW01', ts: ROOT, cursor: 'PAGE2' });
  assert.deepEqual(p2.replies.map(r => r.ts), [REPLY2]); assert.equal(p2.replies[0].edited, true); assert.equal(p2.nextCursor, null);
  const before = calls.length;
  await assert.rejects(l.loadThread({ channelId: 'C0SECRET1', ts: ROOT }), { code: 'thread_not_found' });
  await assert.rejects(l.loadThread({ channelId: 'C0ALLOW01', ts: 'nope' }), { code: 'thread_not_found' });
  await assert.rejects(l.loadThread({ channelId: 'C0ALLOW01', ts: REPLY1 }), { code: 'thread_not_found' }, 'a reply ts is not a thread root');
  assert.equal(calls.length, before + 1, 'only the reply-ts probe reached Slack');
  await assert.rejects(l.loadThread({ channelId: 'C0ALLOW01', ts: ROOT, cursor: '../../x?y' }), StateError);
});

test('reply: stamped with the signed-in name, escaped, posted once per requestId', async () => {
  const { l, calls } = lookup();
  const evil = 'hi <!channel> <@U123> <https://evil.test|click> &amp; ok';
  const req = 'req-0123456789abcdef';
  const r = await l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: evil, userName: 'Alex *Admin*\nRoss', requestId: req });
  const post = calls.find(c => c.method === 'chat.postMessage');
  assert.equal(post.body.channel, 'C0ALLOW01'); assert.equal(post.body.thread_ts, ROOT);
  assert.match(post.body.text, /^\*Alex Admin Ross\* replied via Dispatch:\n/);
  assert.ok(!post.body.text.includes('<!channel>') && !post.body.text.includes('<@U123>') && !post.body.text.includes('<https'), 'mentions and links are neutralised');
  assert.match(post.body.text, /&lt;!channel&gt;/);
  assert.equal(post.body.parse, 'none'); assert.equal(post.body.link_names, false); assert.equal(post.body.unfurl_links, false); assert.equal(post.body.reply_broadcast, false);
  assert.equal(r.message.ts, '1700000300.000400'); assert.equal(r.message.viaDispatch, true);
  assert.ok(calls.findIndex(c => c.method === 'conversations.replies') < calls.findIndex(c => c.method === 'chat.postMessage'), 'thread verified before posting');
  const again = await l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: evil, userName: 'Alex', requestId: req });
  assert.equal(again.replayed, true);
  assert.equal(calls.filter(c => c.method === 'chat.postMessage').length, 1, 'retry with the same requestId posts once');
});

test('reply: bot token is used when set, otherwise the shared user token; users cannot post to other channels or reply timestamps', async () => {
  const bot = lookup({ ...ENV, SLACK_BOT_TOKEN: 'xoxb-BOT' });
  await bot.l.postReply({ channelId: 'G0ALLOW02', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'b'.repeat(20) }).catch(() => {});
  const ok = lookup({ ...ENV, SLACK_BOT_TOKEN: 'xoxb-BOT' });
  await ok.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'c'.repeat(20) });
  assert.equal(ok.calls.find(c => c.method === 'chat.postMessage').token, 'xoxb-BOT');
  assert.equal(ok.calls.find(c => c.method === 'conversations.replies').token, 'xoxp-USER-SECRET');
  const user = lookup();
  await user.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'd'.repeat(20) });
  assert.equal(user.calls.find(c => c.method === 'chat.postMessage').token, 'xoxp-USER-SECRET');
  const bad = lookup();
  await assert.rejects(bad.l.postReply({ channelId: 'C0SECRET1', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'e'.repeat(20) }), { code: 'thread_not_found' });
  await assert.rejects(bad.l.postReply({ channelId: 'C0ALLOW01', threadTs: REPLY1, text: 'x', userName: 'A', requestId: 'f'.repeat(20) }), { code: 'thread_not_found' });
  await assert.rejects(bad.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: '   ', userName: 'A', requestId: 'g'.repeat(20) }), StateError);
  await assert.rejects(bad.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x'.repeat(3001), userName: 'A', requestId: 'h'.repeat(20) }), StateError);
  await assert.rejects(bad.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'short' }), StateError);
  assert.equal(bad.calls.filter(c => c.method === 'chat.postMessage').length, 0, 'nothing posted for refused requests');
});

test('Slack errors map to stable codes (rate limit, revoked token, scope, archived, network)', async () => {
  const run = async errors => { const { l } = lookup(ENV, { errors }); return l.search({ terms }); };
  await assert.rejects(run({ 'search.messages': { status: 429, headers: { 'retry-after': '7' } } }), e => e.code === 'ratelimited' && e.retryAfterSec === 7);
  await assert.rejects(run({ 'search.messages': { error: 'ratelimited' } }), { code: 'ratelimited' });
  for (const e of ['token_revoked', 'invalid_auth', 'account_inactive', 'token_expired']) await assert.rejects(run({ 'search.messages': { error: e } }), { code: 'token_expired' });
  await assert.rejects(run({ 'search.messages': { error: 'missing_scope' } }), { code: 'missing_scope' });
  await assert.rejects(run({ 'search.messages': { error: 'weird' } }), e => e.code === 'server_error' && /weird/.test(e.message));
  const net = createSlackLookup({ config: slackConfig(ENV), fetchImpl: async () => { throw new TypeError('down'); } });
  await assert.rejects(net.search({ terms }), { code: 'unavailable' });
  const { l } = lookup(ENV, { errors: { 'chat.postMessage': { error: 'is_archived' } } });
  await assert.rejects(l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'x', userName: 'A', requestId: 'i'.repeat(20) }), { code: 'cannot_reply' });
  const w = lookup({ ...ENV, SLACK_TEAM_ID: 'T0OTHER' });
  await assert.rejects(w.l.search({ terms }), { code: 'not_configured' });
});

test('escaping helpers', () => {
  assert.equal(slackEscape('<!here> & <b>'), '&lt;!here&gt; &amp; &lt;b&gt;');
  assert.equal(stampedText('', 'hi'), '*A dispatcher* replied via Dispatch:\nhi');
});

// ---- route ----
function route(over = {}) {
  const { l, calls } = lookup(over.env || ENV);
  const audits = [];
  const session = over.session === undefined ? { uid: 'u1', name: 'Alex Rivera', email: 'alex@a2zcs.net' } : over.session;
  const deps = {
    lookup: l, calls, audits,
    authorizeRead: async () => { if (over.deny) throw new StateError('Sign in to the dashboard first (reload the page).', 401); },
    authorizeWrite: async () => { if (over.deny) throw new StateError('Sign in to the dashboard first.', 401); if (over.viewer) throw new StateError('View only: your profile can look at the board but not change it.', 403); },
    sessionFromRequest: () => session,
    isViewerOrBlocked: async () => !!over.viewer,
    audit: (...a) => audits.push(a),
  };
  return deps;
}
const post = (body, headers = {}) => new Request('https://board.test/api/slack-lookup', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://board.test', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('route: status is for signed-in non-viewers and carries the viewer name only', async () => {
  const d = route();
  const ok = await (await routeSlack(new Request('https://board.test/api/slack-lookup?status=1'), d)).json();
  assert.deepEqual(Object.keys(ok).sort(), ['canReply', 'enabled', 'postsAs', 'reason', 'viewerName']);
  const off = await (await routeSlack(new Request('https://board.test/api/slack-lookup?status=1'), { ...route({ env: {} }), isAdminProfile: async () => true })).json();
  assert.equal(off.enabled, false); assert.equal(off.setupHint, true); assert.match(off.reason, /SLACK_USER_TOKEN/);
  const offUser = await (await routeSlack(new Request('https://board.test/api/slack-lookup?status=1'), route({ env: {} }))).json();
  assert.equal(offUser.setupHint, undefined, 'dispatchers get no setup hint');
  assert.equal(ok.viewerName, 'Alex Rivera');
  const v = await (await routeSlack(new Request('https://board.test/api/slack-lookup?status=1'), route({ viewer: true }))).json();
  assert.equal(v.enabled, false);
  assert.equal((await routeSlack(new Request('https://board.test/api/slack-lookup?status=1'), route({ deny: true }))).status, 401);
});

test('route: viewers and signed-out callers are refused before Slack is touched', async () => {
  for (const over of [{ viewer: true }, { deny: true }]) {
    const d = route(over);
    for (const body of [{ op: 'search', jobId: 'j', terms }, { op: 'thread', jobId: 'j', channelId: 'C0ALLOW01', ts: ROOT }, { op: 'reply', jobId: 'j', channelId: 'C0ALLOW01', threadTs: ROOT, text: 'hi', requestId: 'r'.repeat(20) }]) {
      const res = await routeSlack(post(body), d);
      assert.ok([401, 403].includes(res.status));
    }
    assert.equal(d.calls.length, 0);
  }
});

test('route: reply is stamped with the SESSION name, not a client-supplied one; audit carries no message text', async () => {
  const d = route();
  const res = await routeSlack(post({ op: 'reply', jobId: 'j1', channelId: 'C0ALLOW01', threadTs: ROOT, text: 'secret plans', userName: 'Mallory', name: 'Mallory', requestId: 'q'.repeat(20) }), d);
  assert.equal(res.status, 200);
  const posted = d.calls.find(c => c.method === 'chat.postMessage');
  assert.match(posted.body.text, /^\*Alex Rivera\* replied via Dispatch/); assert.ok(!posted.body.text.includes('Mallory'));
  assert.equal(d.audits.length, 1);
  assert.equal(JSON.stringify(d.audits).includes('secret plans'), false);
  assert.equal(d.audits[0][3].chars, 12);
});

test('route: validation and error mapping', async () => {
  const d = route();
  assert.equal((await routeSlack(post('{bad'), d)).status, 400);
  assert.equal((await routeSlack(post({ op: 'search', terms }), d)).status, 400, 'jobId required');
  assert.equal((await routeSlack(post({ op: 'nope', jobId: 'j' }), d)).status, 400);
  assert.equal((await routeSlack(post('x'.repeat(20000)), d)).status, 413);
  assert.equal((await routeSlack(new Request('https://board.test/api/slack-lookup', { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'https://board.test' }, body: '{}' }), d)).status, 415);
  assert.equal((await routeSlack(new Request('https://board.test/api/slack-lookup', { method: 'DELETE' }), d)).status, 405);
  const off = route({ env: {} });
  const r = await routeSlack(post({ op: 'search', jobId: 'j', terms }), off);
  assert.equal(r.status, 503); assert.equal((await r.json()).code, 'not_configured');
  const rl = route(); rl.lookup = { ...rl.lookup, search: async () => { throw new SlackError('x', 'ratelimited', { retryAfterSec: 9 }); } };
  const x = await routeSlack(post({ op: 'search', jobId: 'j', terms }), rl);
  assert.equal(x.status, 429); assert.equal(x.headers.get('retry-after'), '9'); assert.equal((await x.json()).retryAfterSec, 9);
  const boom = route(); boom.lookup = { ...boom.lookup, search: async () => { throw new Error('xoxp-LEAK token in message'); } };
  const y = await routeSlack(post({ op: 'search', jobId: 'j', terms }), boom);
  assert.equal(y.status, 502); assert.doesNotMatch(await y.text(), /xoxp|LEAK/);
});

test('wiring: redirect, function and no browser-side secrets', () => {
  assert.match(fs.readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8'), /from = "\/api\/slack-lookup"\s+to = "\/\.netlify\/functions\/slack-lookup"/);
  for (const f of ['../slack-lookup/slack-core.js', '../slack-lookup/slack-panel.js', '../slack-lookup/slack-loader.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /xox[pb]-|SLACK_USER_TOKEN|SLACK_BOT_TOKEN|slack\.com\/api/, f + ' must not hold or call Slack credentials/endpoints');
  }
});

test('private channel the user token cannot see: bot token reads and replies; without a bot it is refused', async () => {
  const env = { ...ENV, SLACK_ALLOWED_CHANNELS: 'C0ALLOW01,G0PRIVATE' };
  const withBot = lookup({ ...env, SLACK_BOT_TOKEN: 'xoxb-BOT' }, { botOnly: ['G0PRIVATE'] });
  const t = await withBot.l.loadThread({ channelId: 'G0PRIVATE', ts: ROOT });
  assert.equal(t.root.text, 'private job talk'); assert.equal(t.replies.length, 1);
  assert.deepEqual(withBot.calls.filter(c => c.method === 'conversations.replies').map(c => c.token.slice(0, 4)), ['xoxp', 'xoxb'], 'user token tried first, bot second');
  const post = await withBot.l.postReply({ channelId: 'G0PRIVATE', threadTs: ROOT, text: 'hi', userName: 'A', requestId: 'p'.repeat(20) });
  assert.equal(post.ok, true);
  assert.equal(withBot.calls.find(c => c.method === 'chat.postMessage').token, 'xoxb-BOT');
  const noBot = lookup(env, { botOnly: ['G0PRIVATE'] });
  await assert.rejects(noBot.l.loadThread({ channelId: 'G0PRIVATE', ts: ROOT }), { code: 'thread_not_found' });
  const visible = lookup({ ...env, SLACK_BOT_TOKEN: 'xoxb-BOT' });
  await visible.l.loadThread({ channelId: 'G0PRIVATE', ts: ROOT });
  assert.ok(visible.calls.every(c => c.token.startsWith('xoxp')), 'bot not used when the user token can already read it');
});

test('no allow-list: the tokens decide, but DMs and group DMs are never shown or posted to', async () => {
  const dm = new Set(['D0DIRECT01', 'G0GROUPDM1']);
  const f = fakeSlack({ matches: [
    { channel: { id: 'C0SECRET1', name: 'bids' }, ts: ROOT, user: 'U1', text: 'oppK3m9XqR2vLb7NdT4c', permalink: 'https://a2z.slack.com/archives/C0SECRET1/p1700000000000100' },
    { channel: { id: 'D0DIRECT01', is_im: true }, ts: ROOT, user: 'U1', text: 'oppK3m9XqR2vLb7NdT4c dm', permalink: 'https://a2z.slack.com/archives/D0DIRECT01/p1' },
  ] });
  const inner = f.fetchImpl;
  const fetchImpl = async (url, init) => { const u = new URL(url); const b = init?.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams);
    if (u.pathname === '/api/conversations.info' && dm.has(b.channel)) return new Response(JSON.stringify({ ok: true, channel: { id: b.channel, is_mpim: true } }), { headers: { 'content-type': 'application/json' } });
    return inner(url, init); };
  const l = createSlackLookup({ config: slackConfig({ SLACK_USER_TOKEN: 'xoxp-x' }), fetchImpl });
  assert.equal(l.status().enabled, true);
  const r = await l.search({ terms });
  assert.ok(r.threads.length >= 1);
  assert.ok(r.threads.every(t => t.channelId !== 'D0DIRECT01'));
  await assert.rejects(l.loadThread({ channelId: 'D0DIRECT01', ts: ROOT }), { code: 'thread_not_found' });
  await assert.rejects(l.loadThread({ channelId: 'G0GROUPDM1', ts: ROOT }), { code: 'thread_not_found' });
  await assert.rejects(l.postReply({ channelId: 'G0GROUPDM1', threadTs: ROOT, text: 'x', requestId: 'r'.repeat(20), userName: 'Ann' }), { code: 'thread_not_found' });
});

test('errors: Slack refusal codes are surfaced, a bad term is skipped, bot-not-in-channel is actionable', async () => {
  const f = lookup(ENV);
  f.calls.length = 0;
  // unmapped Slack error on search for every term -> the real code reaches the caller
  const bad = lookup(ENV, { errors: { 'search.messages': { error: 'invalid_arguments' } } });
  await assert.rejects(bad.l.search({ terms }), e => e.code === 'server_error' && /invalid_arguments/.test(e.message) && e.slackError === 'invalid_arguments');
  // token not allowed
  const tok = lookup(ENV, { errors: { 'search.messages': { error: 'not_allowed_token_type' } } });
  await assert.rejects(tok.l.search({ terms }), { code: 'missing_scope' });
  // bot not in channel on post
  const nb = lookup({ ...ENV, SLACK_BOT_TOKEN: 'xoxb-B' }, { errors: { 'chat.postMessage': { error: 'not_in_channel' } } });
  await assert.rejects(nb.l.postReply({ channelId: 'C0ALLOW01', threadTs: ROOT, text: 'hi', requestId: 'q'.repeat(20), userName: 'Ann' }), e => e.code === 'cannot_reply' && /Invite the bot/.test(e.message));
});

test('token type mix-ups are caught at config time with a plain reason', () => {
  const a = slackConfig({ SLACK_USER_TOKEN: 'xoxb-bot' }); assert.match(a.reason, /bot\/app token/);
  const b = slackConfig({ SLACK_USER_TOKEN: 'xoxp-ok', SLACK_BOT_TOKEN: 'xapp-wrong' }); assert.match(b.reason, /SLACK_BOT_TOKEN holds an app-level/);
  assert.equal(slackConfig({ SLACK_USER_TOKEN: 'xoxp-ok', SLACK_BOT_TOKEN: 'xoxb-ok' }).reason, '');
});
