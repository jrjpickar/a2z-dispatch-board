// The real Netlify function wiring (session, profile check, env) with the database mocked. No Slack calls.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { signSession } from '../lib/session.mjs';
process.env.SESSION_SECRET = 'slack-fn-test-secret';
let role = null;
const sql = async strings => { const q = strings.join(''); if (q.includes("role = 'blocked'")) return []; if (q.includes('dispatch_user_roles')) return role ? [{ role }] : []; if (q.includes('dispatch_admins')) return []; return []; };
mock.module('../netlify/functions/db.mjs', { namedExports: { db: () => sql, ensureSchema: async () => {} } });
const { default: handler } = await import('../netlify/functions/slack-lookup.mjs');
const tok = u => signSession(u, 'user_id');
const get = user => new Request('https://board.test/api/slack-lookup?status=1', { headers: user ? { 'x-a2z-session': tok(user) } : {} });
const user = { id: 'dispatcher1', name: 'Dana Dispatcher', email: 'dana@example.com' };

test('status: signed out is refused', async () => { assert.equal((await handler(get(null))).status, 401); });
test('status: off with a reason until SLACK_USER_TOKEN and SLACK_ALLOWED_CHANNELS are set', async () => {
  delete process.env.SLACK_USER_TOKEN; delete process.env.SLACK_ALLOWED_CHANNELS;
  const r = await (await handler(get(user))).json();
  assert.equal(r.enabled, false); assert.match(r.reason, /SLACK_USER_TOKEN/); assert.equal(r.setupHint, undefined);
});
test('status: enabled for a dispatcher, never for a viewer; no secrets in the answer', async () => {
  process.env.SLACK_USER_TOKEN = 'xoxp-SECRET'; process.env.SLACK_ALLOWED_CHANNELS = 'C0ALLOW01';
  const { default: fresh } = await import('../netlify/functions/slack-lookup.mjs?fresh=1');
  const body = await (await fresh(get(user))).text();
  assert.equal(JSON.parse(body).enabled, true); assert.equal(JSON.parse(body).viewerName, 'Dana Dispatcher');
  assert.doesNotMatch(body, /xoxp|C0ALLOW/);
  role = 'viewer';
  assert.equal((await (await fresh(get({ ...user, id: 'viewer1' }))).json()).enabled, false);
  role = null;
});
test('post: viewer refused with 403 before Slack', async () => {
  role = 'viewer';
  const res = await handler(new Request('https://board.test/api/slack-lookup', { method: 'POST', headers: { origin: 'https://board.test', 'content-type': 'application/json', 'x-a2z-session': tok({ ...user, id: 'viewer2' }) }, body: JSON.stringify({ op: 'search', jobId: 'j', terms: [{ kind: 'id', value: 'abc' }] }) }));
  assert.equal(res.status, 403); role = null;
});
test('status: admin sees a setup hint when lookup is off', async () => {
  delete process.env.SLACK_USER_TOKEN; delete process.env.SLACK_ALLOWED_CHANNELS;
  const { default: fresh } = await import('../netlify/functions/slack-lookup.mjs?fresh=2');
  const r = await (await fresh(get({ id: 'x', name: 'Jesse Pickar', email: 'jesse@a2zcs.net' }))).json();
  assert.equal(r.enabled, false); assert.equal(r.setupHint, true);
});
