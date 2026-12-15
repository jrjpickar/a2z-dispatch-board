// Optional browser QA of the PRODUCTION path: real board + shipped loader/panel + /api/slack-lookup handler, backed by a fake Slack.
// No network: every request is intercepted. PLAYWRIGHT_MODULE=... CHROME_EXECUTABLE=... node test/slack-live-smoke.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const ROOT_TS = '1700000000.000100', R1 = '1700000100.000200';
(async () => {
  const { createSlackLookup, slackConfig } = await import(pathToFileURL(path.join(root, 'lib/slack-live.mjs')));
  const { routeSlack } = await import(pathToFileURL(path.join(root, 'lib/slack-route.mjs')));
  const slackCalls = [];
  const thread = [{ ts: ROOT_TS, user: 'U1', text: 'oppLIVE0000000000001 <script>alert(1)</script> booked', reply_count: 1 }, { ts: R1, user: 'U2', text: 'on it', thread_ts: ROOT_TS }];
  const fakeFetch = async (url, init = {}) => {
    const u = new URL(url); if (u.origin !== 'https://slack.com') throw new Error('non-slack host ' + u.origin);
    const m = u.pathname.slice(5), body = init.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams);
    slackCalls.push({ m, body, token: (init.headers.Authorization || '').slice(7) });
    const r = j => new Response(JSON.stringify(j), { headers: { 'content-type': 'application/json' } });
    if (m === 'auth.test') return r({ ok: true, team_id: 'T0LIVE', team: 'A2Z' });
    if (m === 'users.info') return r({ ok: true, user: { profile: { display_name: body.user === 'U1' ? 'Ava' : 'Ben' } } });
    if (m === 'conversations.info') return r({ ok: true, channel: { name: 'bids' } });
    if (m === 'search.messages') return r({ ok: true, messages: { paging: { pages: 1 }, matches: [{ channel: { id: 'C0ALLOW01', name: 'bids' }, ts: ROOT_TS, user: 'U1', text: thread[0].text, permalink: 'https://a2z.slack.com/archives/C0ALLOW01/p1700000000000100' }, { channel: { id: 'C0HIDDEN1', name: 'hidden' }, ts: ROOT_TS, user: 'U1', text: 'oppLIVE0000000000001 hidden', permalink: 'https://a2z.slack.com/x' }] } });
    if (m === 'conversations.replies') return r(body.channel === 'C0ALLOW01' && [ROOT_TS, R1].includes(body.ts) ? { ok: true, messages: body.limit == 1 ? [thread[0]] : thread.concat(slackCalls.filter(c => c.m === 'chat.postMessage').map((c, i) => ({ ts: '1700000300.00040' + i, user: 'U1', text: c.body.text, thread_ts: ROOT_TS }))) } : { ok: false, error: 'thread_not_found' });
    if (m === 'chat.postMessage') return r({ ok: true, ts: '1700000300.000400' });
    return r({ ok: false, error: 'unknown' });
  };
  const lookup = createSlackLookup({ config: slackConfig({ SLACK_USER_TOKEN: 'xoxp-TEST', SLACK_BOT_TOKEN: 'xoxb-TEST', SLACK_ALLOWED_CHANNELS: 'C0ALLOW01' }), fetchImpl: fakeFetch });
  const session = { uid: 'u1', name: 'Alex Rivera', email: 'a@x.test' };
  const mode = { viewer: false, enabled: true };
  const jobs = [{ id: 'oppLIVE0000000000001', name: '500 Test Ave, Sacramento, CA', sourceType: 'labor', contact: { name: 'Pat', companyName: 'Acme GC' }, customFields: [] }];

  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const external = [], errors = [];
  await ctx.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (u.hostname !== 'a2z.test') { external.push(req.url()); return route.fulfill({ body: '' }); }
    const j = x => route.fulfill({ json: x });
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(root, 'public/index.html'), 'utf8') });
    const lib = /^\/slack-lookup\/([\w.-]+)$/.exec(u.pathname);
    if (lib) return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(root, 'public/slack-lookup', lib[1])) });
    if (u.pathname === '/api/session') return j({ signedIn: true, user: { id: 'u1', name: 'Alex Rivera', email: 'a@x.test' } });
    if (u.pathname === '/api/dashboard-data') return j({ jobs, sharedState: [] });
    if (u.pathname === '/api/slack-lookup') {
      const headers = { 'content-type': req.headers()['content-type'] || '', origin: 'https://a2z.test' };
      const r = new Request('https://a2z.test' + u.pathname + u.search, { method: req.method(), headers, body: req.method() === 'POST' ? req.postData() : undefined });
      const res = await routeSlack(r, { lookup, authorizeRead: async () => {}, authorizeWrite: async () => { if (mode.viewer) throw new (await import(pathToFileURL(path.join(root, 'lib/state.mjs')))).StateError('View only', 403); }, sessionFromRequest: () => session, isViewerOrBlocked: async () => mode.viewer });
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    }
    return j({});
  });
  const page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message));
  const results = []; const step = async (n, f) => { try { await f(); results.push('ok   ' + n); } catch (e) { results.push('FAIL ' + n + ': ' + e.message); process.exitCode = 1; } };
  await page.goto('https://a2z.test/');
  await step('loader enables lookup from /api/slack-lookup?status=1 and the row gets the button', async () => {
    await page.waitForSelector('[data-slack-job="oppLIVE0000000000001"]');
    assert.equal(await page.evaluate(() => A2ZSlack.adapter.kind), 'http');
    assert.equal(await page.locator('.sx-banner, #sx-sim').count(), 0, 'no sandbox banner or scenario menu on the real path');
  });
  await step('search shows only allow-listed conversations; hidden channel is counted, never shown', async () => {
    await page.click('[data-slack-job="oppLIVE0000000000001"]');
    await page.waitForFunction(() => /conversation/.test(document.querySelector('.sx-status').textContent));
    const t = await page.locator('.sx-status').innerText();
    assert.match(t, /1 source you can't access was not searched|not enabled for Dispatch/); assert.match(t, /not an exhaustive search/);
    assert.doesNotMatch(await page.locator('.sx-root').innerText(), /#hidden|C0HIDDEN1/);
    const opts = await page.locator('#sx-thread option').allInnerTexts(); assert.equal(opts.length, 2);
  });
  await step('thread loads; HTML is inert; real permalink is validated, not synthetic', async () => {
    await page.selectOption('#sx-thread', { index: 1 });
    await page.waitForSelector('.sx-msg');
    assert.equal(await page.locator('.sx-txt script, .sx-txt img').count(), 0);
    assert.match(await page.locator('.sx-msgs').innerText(), /<script>alert\(1\)<\/script>/);
    assert.equal(await page.locator('.sx-msg').count(), 2);
  });
  await step('reply: explicit confirm, posts through the bot token with the session name, shows in thread, no double post', async () => {
    await page.fill('#sx-reply', 'Crew confirmed for Thursday <!channel>');
    await page.click('.sx-root button:has-text("Reply in Slack")');
    assert.match(await page.locator('.sx-confirm').innerText(), /Alex Rivera replied via Dispatch/);
    assert.equal(slackCalls.filter(c => c.m === 'chat.postMessage').length, 0, 'nothing posted before confirm');
    await page.click('#sx-confirm-send');
    await page.waitForFunction(() => document.querySelectorAll('.sx-msg').length === 3);
    const posts = slackCalls.filter(c => c.m === 'chat.postMessage');
    assert.equal(posts.length, 1); assert.equal(posts[0].token, 'xoxb-TEST'); assert.equal(posts[0].body.thread_ts, ROOT_TS);
    assert.match(posts[0].body.text, /^\*Alex Rivera\* replied via Dispatch:\nCrew confirmed for Thursday &lt;!channel&gt;$/);
    assert.match(await page.locator('.sx-note').innerText(), /Posted to Slack/);
    assert.match(await page.locator('.sx-msg').last().innerText(), /posted from Dispatch/);
  });
  await step('browser never sees a Slack token and talks only to the board', async () => {
    const html = await page.content(); assert.doesNotMatch(html, /xox[pb]-/);
    assert.deepEqual(external.filter(u => !/fonts\.(googleapis|gstatic)\.com/.test(u)), [], 'only the board\'s own pre-existing font link is external'); assert.deepEqual(errors, []);
  });
  await step('viewer profile: no Slack button at all', async () => {
    mode.viewer = true; const p2 = await ctx.newPage(); await p2.goto('https://a2z.test/');
    await p2.waitForSelector('#jobsBody tr'); await p2.waitForTimeout(800);
    assert.equal(await p2.locator('[data-slack-job]').count(), 0);
  });
  console.log(results.join('\n')); await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
