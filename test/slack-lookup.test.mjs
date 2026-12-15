// Slack conversation lookup sandbox: pure logic, fixture adapter, server and standard-build isolation.
// Local fixtures only. No Slack, GHL, Make, Twilio or database access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Core = require('../slack-lookup/slack-core.js');
const Fx = require('../slack-sandbox/slack-fixtures.js');
const [J1, J2, J3] = Fx.JOBS;
const termsOf = (job, aliases = []) => Core.buildTerms({ id: job.id, name: job.name, client: job.contact.name, companyName: job.contact.companyName }, aliases);
const adapter = (o) => Fx.createFixtureAdapter({ delayMs: 0, ...o });

async function fullSearch(a, job, terms = termsOf(job)) {
  let raw = [], cursor = null, pages = 0, last;
  do { last = await a.search({ job, terms, cursor }); raw = raw.concat(last.threads); cursor = last.nextCursor; pages++; } while (cursor && pages < 20);
  return { raw, pages, last, rows: Core.dedupeAndRank(raw, terms, {}) };
}
const row = (rows, text) => rows.find(r => r.thread.root.text.includes(text) || r.thread.hitReplies.some(x => x.text.includes(text)));

test('terms come from stable ids, address and aliases; client alone is weak', () => {
  const kinds = termsOf(J1, ['Maple TI']).map(t => t.kind);
  assert.deepEqual(kinds, ['id', 'shortid', 'address', 'client', 'alias']);
  const kind = t => Core.matchText(t, termsOf(J1)).map(s => s.kind);
  assert.deepEqual(kind('see 1420 North Maple Ridge Drive'), ['address']);
  assert.deepEqual(kind('1420 n. maple ridge dr.'), ['address']);
  assert.deepEqual(kind('1420 Maple Ridge Ct, Folsom'), ['street-name'], 'a different street suffix is a different street');
  assert.deepEqual(kind('call 1420 about it'), [], 'a street number alone is no evidence');
  assert.deepEqual(kind('Hartwell Properties called'), ['client'], 'a shared client is a weak signal only');
  assert.deepEqual(kind(J1.id), ['id']);
  assert.deepEqual(kind(`job ${J1.id.slice(-8)}`), ['shortid']);
  assert.deepEqual(kind(`opp ${J2.id}`), [], 'another job id never matches');
  assert.equal(Core.buildTerms({ id: 'x1', name: 'Cedar Gym Strip-out' }).find(t => t.kind === 'project').value, 'Cedar Gym Strip-out', 'a name without a street number is a project name');
});

test('ranking, reasons and deduplication', async () => {
  const { raw, rows, pages } = await fullSearch(adapter(), J1);
  assert.ok(pages > 1, 'search is paginated');
  assert.ok(raw.length > rows.length, 'duplicate hits are returned by the adapter');
  const keys = rows.map(r => r.key);
  assert.equal(new Set(keys).size, keys.length, 'deduped by workspace+channel+root ts');
  const quick = row(rows, 'Quick pricing');
  assert.equal(quick.level, 'strong');
  assert.deepEqual(quick.where, ['reply'], 'reply-only hit resolves to its parent thread');
  assert.equal(quick.thread.root.text.startsWith('Quick pricing'), true);
  assert.ok(quick.reasons.some(x => x.startsWith('Full address')), 'visible reason');
  assert.equal(row(rows, 'Dumpster for 1420').thread.replyCount, 0, 'standalone post with zero replies is included');
  const amb = row(rows, 'Hartwell Properties asked');
  assert.equal(amb.level, 'uncertain', 'shared client + street name is ambiguous');
  assert.ok(!rows.some(r => /Lookalike|truck 4|Cedar Court/.test(r.thread.root.text)), 'lookalike and unrelated threads excluded');
  assert.ok(rows.map(r => r.level).lastIndexOf('strong') < rows.map(r => r.level).indexOf('uncertain'), 'strong first');
  const del = (await fullSearch(adapter(), J2)).rows.find(r => r.thread.root.deleted);
  assert.ok(del && del.where.includes('reply') && del.level === 'strong', 'reply hit under a deleted parent still resolves to the thread');
  assert.ok(row(rows, J1.id.slice(-8)), 'short-id-only mention is found');
});

test('ambiguous matches are not bound unless the user includes them; exclude hides them', async () => {
  const { raw } = await fullSearch(adapter(), J1);
  const t = termsOf(J1);
  const base = Core.dedupeAndRank(raw, t, {});
  const amb = base.find(r => r.level === 'uncertain');
  assert.equal(amb.decision, null, 'never auto-bound');
  const inc = Core.dedupeAndRank(raw, t, { [amb.key]: 'include' }).find(r => r.key === amb.key);
  assert.equal(inc.decision, 'include');
  const exc = Core.dedupeAndRank(raw, t, { [amb.key]: 'exclude' }).find(r => r.key === amb.key);
  assert.equal(exc.decision, 'exclude');
});

test('the same channel and root ts in two workspaces stay separate; timestamps stay strings', async () => {
  const { rows } = await fullSearch(adapter(), J1);
  const same = rows.filter(r => r.thread.root.ts === Fx.buildThreads()[0].root.ts && r.thread.channelId === 'C01BIDS');
  assert.equal(same.length, 2);
  assert.notEqual(same[0].thread.workspace, same[1].thread.workspace);
  assert.ok(rows.every(r => typeof r.thread.root.ts === 'string' && Core.isTs(r.thread.root.ts)));
  assert.equal(Core.cmpTs('1764691200.000100', '1764691200.000020'), 1);
  assert.equal(Core.cmpTs('999999999.5', '1000000000.1'), -1);
  assert.equal(Core.cmpTs('1764691200.1', '1764691200.100000'), 0);
});

test('no cross-job leakage between similar jobs', async () => {
  const a = adapter();
  const r1 = (await fullSearch(a, J1)).rows, r2 = (await fullSearch(a, J2)).rows, r3 = (await fullSearch(a, J3)).rows;
  const strong = rows => rows.filter(r => r.level === 'strong').map(r => r.key);
  assert.equal(strong(r1).filter(k => strong(r2).includes(k)).length, 0, 'job 1 and job 2 share no strong thread');
  const other = r1.find(r => r.thread.root.text.includes(J2.id));
  assert.ok(!other || (other.level === 'uncertain' && other.decision === null), 'job 2 thread is at most an unbound ambiguous hit for job 1');
  assert.ok(row(r2, J2.id) && row(r2, J2.id).level === 'strong');
  const back = r2.filter(r => r.thread.root.text.includes(J1.id));
  assert.ok(back.every(r => r.level !== 'strong'), 'job 1 threads are never strong for job 2');
  assert.ok(r3.length === 1 && r3[0].thread.root.text.includes('Cedar Court'), 'job 3 only gets its own thread');
  assert.ok(r2.find(r => r.thread.root.text.includes('Hartwell Properties asked')).level === 'uncertain', 'the shared-client thread is ambiguous for both jobs');
});

test('long threads paginate, stay chronological, and keep edited/deleted markers', async () => {
  const a = adapter();
  const { rows } = await fullSearch(a, J1);
  const t = rows.find(r => r.thread.replyCount === 45).thread;
  let replies = [], cursor = null, pages = 0, root;
  do {
    const p = await a.loadThread({ workspace: t.workspace, channelId: t.channelId, ts: t.root.ts, cursor });
    replies = replies.concat(p.replies); cursor = p.nextCursor; root = p.root; pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.equal(replies.length, 45);
  assert.equal(new Set(replies.map(r => r.ts)).size, 45);
  for (let i = 1; i < replies.length; i++) assert.ok(Core.cmpTs(replies[i - 1].ts, replies[i].ts) < 0, 'chronological');
  assert.ok(replies.some(r => r.edited) && replies.some(r => r.deleted));
  assert.ok(root.text.includes(J1.id));
});

test('adapter states: error, rate limit, expired, no results, partial and permission-limited are never exhaustive', async () => {
  const run = async (s, o) => { const a = adapter(o); a.setScenario(s); return a.search({ job: J1, terms: termsOf(J1) }); };
  await assert.rejects(run('error'), { code: 'server_error' });
  await assert.rejects(run('ratelimited'), e => e.code === 'ratelimited' && e.retryAfterSec > 0);
  await assert.rejects(run('expired'), { code: 'token_expired' });
  const a = adapter(); a.setScenario('error'); await assert.rejects(a.search({ job: J1, terms: termsOf(J1) })); assert.equal(a.getScenario(), 'normal', 'error is transient');
  const none = await run('none'); assert.deepEqual(none.threads, []); assert.equal(none.complete, true);
  const lim = (await fullSearch(Object.assign(adapter(), {}), J1)).last;
  assert.equal(lim.complete, true);
  const al = adapter(); al.setScenario('limited');
  const l = await fullSearch(al, J1); assert.equal(l.last.complete, false); assert.ok(l.last.restricted.length === 2);
  const ap = adapter(); ap.setScenario('partial');
  const p = await fullSearch(ap, J1); assert.equal(p.last.complete, false); assert.ok(p.last.notices.length, 'partial says so');
  await assert.rejects(adapter({ permittedJobIds: [J2.id] }).search({ job: J1, terms: termsOf(J1) }), { code: 'job_not_permitted' });
});

test('search and thread loads are cancellable', async () => {
  const a = Fx.createFixtureAdapter({ delayMs: 200 });
  const ctl = new AbortController();
  const p = a.search({ job: J1, terms: termsOf(J1), signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, { name: 'AbortError' });
  const ctl2 = new AbortController(); ctl2.abort();
  await assert.rejects(a.loadThread({ workspace: Fx.WS, channelId: 'C01BIDS', ts: '1', signal: ctl2.signal }), { name: 'AbortError' });
});

test('synthetic links never navigate; only https slack.com links validate', () => {
  assert.equal(Core.isSyntheticUrl('https://sandbox.invalid/x'), true);
  assert.equal(Core.safeSlackUrl('https://sandbox.invalid/x'), null);
  assert.equal(Core.safeSlackUrl('https://acme.slack.com/archives/C1/p1'), 'https://acme.slack.com/archives/C1/p1');
  for (const bad of ['http://acme.slack.com/x', 'javascript:alert(1)', 'https://slack.com.evil.test/x', 'https://evil.test/?u=slack.com', 'https://u:p@acme.slack.com/', 'https://acme.slack.com:8443/', 'data:text/html,x', '']) assert.equal(Core.safeSlackUrl(bad), null, bad);
});

test('every synthetic permalink is non-navigating', () => {
  for (const t of Fx.buildThreads()) assert.ok(Core.isSyntheticUrl(t.permalink) && !Core.safeSlackUrl(t.permalink));
});

test('standard build ships only core, panel and loader; sandbox fixtures, boot and server stay out', async () => {
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const hookLines = index.split('\n').filter(l => /A2ZSlack\b/.test(l));
  assert.equal(hookLines.length, 1, 'one guarded hook line');
  assert.match(hookLines[0], /\$\{window\.A2ZSlack \? window\.A2ZSlack\.jobButton\(j\) : ''\}/);
  assert.equal((index.match(/slack-lookup\//g) || []).length, 1, 'one loader script tag');
  assert.doesNotMatch(index, /slack-sandbox|A2ZSlackFixtures|A2ZSlackSandbox/);
  const build = fs.readFileSync(path.join(root, 'scripts/build.mjs'), 'utf8');
  assert.doesNotMatch(build, /slack-sandbox/, 'build never touches slack-sandbox/');
  assert.match(build, /\['slack-core\.js', 'slack-panel\.js', 'slack-loader\.js'\]/);
  const pub = path.join(root, 'public');
  if (fs.existsSync(path.join(pub, 'slack-lookup'))) {
    const all = []; const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => e.isDirectory() ? walk(path.join(d, e.name)) : all.push(path.relative(pub, path.join(d, e.name))));
    walk(pub);
    assert.deepEqual(all.filter(f => /slack|sandbox/i.test(f)).sort(), ['slack-lookup/slack-core.js', 'slack-lookup/slack-loader.js', 'slack-lookup/slack-panel.js']);
    for (const f of all.filter(f => f.startsWith('slack-lookup/'))) assert.doesNotMatch(fs.readFileSync(path.join(pub, f), 'utf8'), /A2ZSlackFixtures|sandbox\.invalid|Sandbox Dispatcher|T0SBX/, f + ' carries no synthetic data');
  }
  for (const dir of ['lib', 'netlify/functions', 'driver-app']) for (const f of fs.readdirSync(path.join(root, dir))) if (/\.(m?js|html)$/.test(f)) assert.doesNotMatch(fs.readFileSync(path.join(root, dir, f), 'utf8'), /slack-sandbox|A2ZSlackFixtures/, `${dir}/${f}`);
});

test('fixture reply is simulated, idempotent, stays in its own thread and never claims to be Slack', async () => {
  const a = adapter();
  const { rows } = await fullSearch(a, J1);
  const t = row(rows, 'Site walk at 1420').thread;
  const req = 'sandbox-request-0001';
  const r1 = await a.postReply({ workspace: t.workspace, channelId: t.channelId, threadTs: t.root.ts, text: ' hello ', requestId: req });
  assert.equal(r1.message.simulated, true); assert.match(r1.message.text, /replied via Dispatch:\nhello$/);
  const again = await a.postReply({ workspace: t.workspace, channelId: t.channelId, threadTs: t.root.ts, text: 'hello', requestId: req });
  assert.equal(again.replayed, true);
  const page = await a.loadThread({ workspace: t.workspace, channelId: t.channelId, ts: t.root.ts });
  assert.equal(page.replies.filter(m => m.simulated).length, 1);
  assert.ok(Core.cmpTs(page.replies[page.replies.length - 1].ts, page.replies[page.replies.length - 2].ts) > 0, 'chronological');
  const other = row(rows, 'Dumpster for 1420').thread;
  assert.equal((await a.loadThread({ workspace: other.workspace, channelId: other.channelId, ts: other.root.ts })).replies.length, 0, 'no leakage into other threads');
  await assert.rejects(a.postReply({ workspace: t.workspace, channelId: t.channelId, threadTs: t.root.ts, text: '  ', requestId: 'sandbox-request-0002' }));
});

test('sandbox server binds 127.0.0.1, injects only sandbox scripts, applies a strict CSP and refuses writes', async () => {
  const { server, CSP, page } = require('../scripts/slack-sandbox-server.cjs');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    assert.equal(server.address().address, '127.0.0.1');
    const get = (p, method = 'GET') => new Promise((res, rej) => http.request({ host: '127.0.0.1', port: server.address().port, path: p, method }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b })); }).on('error', rej).end());
    const home = await get('/');
    assert.equal(home.status, 200);
    assert.equal(home.headers['content-security-policy'], CSP);
    assert.match(CSP, /connect-src 'self'/);
    assert.doesNotMatch(home.body, /fonts\.googleapis|fonts\.gstatic/);
    assert.match(home.body, /\/slack-sandbox\/sandbox-boot\.js/);
    assert.match(home.body, /\/slack-lookup\/slack-loader\.js/);
    assert.equal((await get('/slack-lookup/slack-core.js')).status, 200);
    assert.equal((await get('/slack-sandbox/slack-fixtures.js')).status, 200);
    assert.equal((await get('/slack-sandbox/slack-core.js')).status, 404, 'moved file is not served from the sandbox folder');
    assert.equal((await get('/slack-sandbox/../package.json')).status, 404);
    assert.equal((await get('/package.json')).status, 404);
    assert.equal((await get('/', 'POST')).status, 405);
    assert.ok(page().includes('/slack-sandbox/slack-fixtures.js'));
    assert.equal(CSP.includes('slack.com'), false);
  } finally { server.close(); }
});
